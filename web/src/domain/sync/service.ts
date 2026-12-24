/**
 * Сервис синхронизации Этапа 2 (T2.1–T2.7): Яндекс.Диск WebDAV как транспорт,
 * E2E AES-256-GCM (crypto.ts), immutable-батчи + кворум acks + компактация
 * (batches.ts), LWW-слияние с tombstones (merge.ts).
 *
 * Протокол:
 *   /Kaznachei/<familyId>/batches/<deviceId>/<seq:12>.json — immutable-батч
 *   /Kaznachei/<familyId>/pointers/<deviceId>.json — указатель (acked, lastSeenAt)
 *   /Kaznachei/<familyId>/snapshot-<n:12>.json — компактация
 *
 * Устройство за цикл runSync: PUSH outbox → батч (один раз записан — не
 * перезаписывается), PULL чужих батчей (LWW-merge), запись указателя (ack),
 * компактация подтверждённых всеми активными устройствами батчей.
 */
import {
  STORE,
  StoreName,
  SyncOutboxItem,
  getAll,
  getOne,
  outboxEntries,
  deleteOutboxBySeq,
  putMany,
  putOne,
  loadLocalSettings,
  notifyDataChanged,
} from "@/db/db";
import { notifyAfterDataChange } from "@/domain/notifications";
import { LocalSyncState, LocalDeviceSettings, SyncableEntity } from "@/db/schema";
import {
  base64UrlToBytes,
  bytesToBase64,
  bytesToBase64Url,
  decryptFromFamily,
  encryptForFamily,
  generateFamilyKey,
  syncAad,
  utf8Bytes,
  utf8FromBytes,
} from "./crypto";
import {
  BatchChange,
  SYNCED_STORES,
  SyncedStore,
  batchPath,
  filterBatchChanges,
  isSyncableEntity,
  padSeq,
  parseBatchFile,
  parseBatchName,
  parsePointerFile,
  parseSnapshotFile,
  parseSnapshotName,
  pointerPath,
  snapshotPath,
  sortBatchPaths,
  SyncBatch,
  SyncPointer,
} from "./batches";
import { mergeRemoteChanges, remoteWins } from "./merge";
import {
  SyncTransport,
  bodyText,
  transportErrorText,
  parsePropfindHrefs,
} from "./webdav";

export const DISK_ROOT = "Kaznachei";
/** Лимит активных устройств семьи (ТЗ раздел 2; T2.5). */
export const MAX_ACTIVE_DEVICES = 10;
export const SECRET_FAMILY_KEY = "sync:family_key";
/** base64("login:пароль приложения") — на Android живёт в EncryptedSharedPreferences. */
export const SECRET_WEBDAV_CREDS = "sync:webdav_creds";
/** v1.7.0: долгосрочный refresh_token Google (scope drive.file) — EncryptedSharedPreferences. */
export const SECRET_GDRIVE_REFRESH_TOKEN = "sync:gdrive_refresh_token";
/** v1.7.0: fileId папки семьи Kaznachei/<familyId> на Google Диске. */
export const SECRET_GDRIVE_ROOT_FOLDER_ID = "sync:gdrive_root_folder_id";
export const MAX_BATCH_CHANGES = 500;
/** Компактация: не раньше N файлов в batches/ (не считая каталоги). */
export const COMPACT_AFTER_BATCHES = 40;
/** Предел батчей за один pull (безопасность от бесконечных каталогов). */
export const MAX_PULL_BATCHES = 300;

// ---------------------------------------------------------------------------
// Секреты (T2.2): Android — EncryptedSharedPreferences через мост; web — IndexedDB
// ---------------------------------------------------------------------------

export interface SecretStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Браузерный SecretStore: LocalDeviceSettings.syncSecrets (same-origin IndexedDB). */
export function createLocalSecretStore(db: IDBDatabase): SecretStore {
  const read = async (): Promise<LocalDeviceSettings> => loadLocalSettings(db);
  return {
    async get(key) {
      const local = await read();
      const s = local.syncSecrets ?? {};
      return (s as Record<string, string | undefined>)[key] ?? null;
    },
    async set(key, value) {
      const local = await read();
      const next: Record<string, string | undefined> = { ...(local.syncSecrets ?? {}) };
      next[key] = value;
      await putOne(db, STORE.localSettings, { ...local, syncSecrets: next });
    },
    async delete(key) {
      const local = await read();
      const next: Record<string, string | undefined> = { ...(local.syncSecrets ?? {}) };
      delete next[key];
      await putOne(db, STORE.localSettings, { ...local, syncSecrets: next });
    },
  };
}

// ---------------------------------------------------------------------------
// Подключение: код/QR (T2.5) и команды connect/join/disconnect
// ---------------------------------------------------------------------------

export interface ConnectionPayload {
  v: 1;
  familyId: string;
  familyKey: string;
  /** Имя семьи. */
  label: string;
  /** v1.7.0: транспорт. Отсутствие поля = "webdav" (коды v1.6.x совместимы). */
  provider?: "webdav" | "gdrive";
  /** Только webdav: логин и пароль приложения Яндекса (личная передача по QR). */
  webdavLogin?: string;
  webdavPassword?: string;
  /** Только gdrive: fileId папки Kaznachei/<familyId> и refresh_token Google. */
  rootFolderId?: string;
  refreshToken?: string;
}

const CONNECTION_RE = /^KAZ1\.([A-Za-z0-9_-]+)$/;

/** Код подключения для QR/копирования: KAZ1.<base64url(json payload)>. */
export function buildConnectionCode(payload: ConnectionPayload): string {
  const json = JSON.stringify(payload);
  // v2.1.2 (P3): bytesToBase64Url(utf8Bytes(json)) вместо устаревших
  // escape/unescape — честное UTF-8 → base64url (кириллица/emoji в label
  // не зависят от latin1-трюка escape/encodeURIComponent).
  const b64 = bytesToBase64Url(utf8Bytes(json));
  return `KAZ1.${b64}`;
}

/** Допустимые символы refresh_token Google (base64url-подобные + «1//…» со слэшами). */
const GDRIVE_REFRESH_RE = /^[A-Za-z0-9._/-]{16,512}$/;
/** fileId Google Drive — [A-Za-z0-9_-], 8–128. */
const GDRIVE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function parseConnectionCode(code: string): ConnectionPayload {
  const m = CONNECTION_RE.exec(code.trim());
  if (!m) throw new Error("Код подключения не распознан (ожидается KAZ1.…)");
  let json: string;
  try {
    // v2.1.2 (P3): base64url → байты → TextDecoder вместо устаревшего
    // escape/atob-трюка (честное декодирование UTF-8 payload).
    json = utf8FromBytes(base64UrlToBytes(m[1]));
  } catch {
    throw new Error("Код подключения повреждён");
  }
  // v2.1.2 (P2): битый JSON внутри валидного base64 (обрезанный QR,
  // повреждённый код) — раньше наружу уходил сырой SyntaxError JSON.parse.
  let parsed: Partial<ConnectionPayload>;
  try {
    parsed = JSON.parse(json) as Partial<ConnectionPayload>;
  } catch {
    throw new Error("Код подключения повреждён");
  }
  if (
    parsed.v !== 1 ||
    typeof parsed.familyId !== "string" ||
    typeof parsed.familyKey !== "string" ||
    typeof parsed.label !== "string"
  ) {
    throw new Error("Код подключения неполный — отсканируйте QR с первого устройства");
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(parsed.familyId)) throw new Error("Некорректный familyId в коде");
  if (!/^[A-Za-z0-9_-]{43}$/.test(parsed.familyKey)) throw new Error("Некорректный familyKey в коде");
  // v1.7.0: валидация по провайдеру. Отсутствие provider = WebDAV (коды v1.6.x).
  if (parsed.provider === "gdrive") {
    if (typeof parsed.rootFolderId !== "string" || !GDRIVE_ID_RE.test(parsed.rootFolderId)) {
      throw new Error("Код не содержит rootFolderId Google Диска — отсканируйте QR с первого устройства");
    }
    if (typeof parsed.refreshToken !== "string" || !GDRIVE_REFRESH_RE.test(parsed.refreshToken)) {
      throw new Error("Код не содержит refreshToken Google — отсканируйте QR с первого устройства");
    }
    return parsed as ConnectionPayload;
  }
  if (parsed.provider !== undefined && parsed.provider !== "webdav") {
    throw new Error("Неизвестный провайдер синхронизации в коде — обновите приложение");
  }
  if (
    typeof parsed.webdavLogin !== "string" ||
    typeof parsed.webdavPassword !== "string"
  ) {
    throw new Error("Код подключения неполный — отсканируйте QR с первого устройства");
  }
  return parsed as ConnectionPayload;
}

export interface SyncIdentity {
  deviceId: string;
  /** Локальный Member.id этого устройства (создаётся при seed/миграции). */
  memberId: string;
}

export interface SyncConfig {
  familyId: string;
  webdavLogin: string;
  label: string;
  /** v1.7.0: транспорт синхронизации (по умолчанию webdav). */
  provider?: "webdav" | "gdrive";
}

/** base64("login:password приложения") — формат ключа SECRET_WEBDAV_CREDS. */
export function credsBase64(login: string, password: string): string {
  // v2.1.2 (P3): bytesToBase64(utf8Bytes(...)) вместо escape/unescape.
  return bytesToBase64(utf8Bytes(`${login}:${password}`));
}

export function familyDir(familyId: string): string {
  return `${DISK_ROOT}/${familyId}`;
}

/** Проверка доступности Диска/учётных данных: PROPFIND корня Depth 0. */
export async function probeTransport(transport: SyncTransport): Promise<void> {
  const res = await transport.request("PROPFIND", "", utf8Bytes(""));
  if (res.status === 0) throw new Error(transportErrorText(res, "Диск недоступен"));
  if (res.status === 401 || res.status === 403) throw new Error(transportErrorText(res, "Подключение"));
  if (res.status >= 200 && res.status < 400) return;
  throw new Error(transportErrorText(res, "Подключение"));
}

export interface ConnectDeps {
  db: IDBDatabase;
  transport: SyncTransport;
  secrets: SecretStore;
  identity: SyncIdentity;
  /** webdav: обязательны для connectNewFamily (join берёт их из кода). */
  webdavLogin?: string;
  webdavPassword?: string;
  label: string;
  /** v1.7.0: транспорт (по умолчанию webdav). */
  provider?: "webdav" | "gdrive";
  /** v1.7.0: gdrive — refresh_token, полученный по OAuth (записывается в секреты). */
  gdriveRefreshToken?: string;
  /** v1.7.0: gdrive — гарантирует папку Kaznachei/<familyId> и возвращает её fileId. */
  resolveRootFolder?: (familyId: string) => Promise<string>;
  nowIso?: string;
}

async function saveSyncConfig(db: IDBDatabase, config: SyncConfig, acked: Record<string, number>, snapshotN: number): Promise<void> {
  const local = await loadLocalSettings(db);
  const sync: LocalSyncState = {
    enabled: true,
    familyId: config.familyId,
    webdavLogin: config.webdavLogin,
    label: config.label,
    provider: config.provider ?? "webdav",
    connectedAt: new Date().toISOString(),
    lastSyncAt: null,
    lastOutcome: null,
    acked,
    snapshotN,
  };
  await putOne(db, STORE.localSettings, { ...local, sync });
}

/** Каталоги семьи на Диске; 405 = уже существует (норма). */
export async function ensureDirs(transport: SyncTransport, familyId: string, deviceId?: string): Promise<void> {
  const dirs = [DISK_ROOT, familyDir(familyId), `${familyDir(familyId)}/batches`, `${familyDir(familyId)}/pointers`];
  // v1.6.1 (баг v1.6.0): батчи пишутся в batches/<deviceId>/ — без MKCOL
  // подкаталога устройства PUT ловил 409 Conflict на Яндекс.Диске.
  if (deviceId) dirs.push(`${familyDir(familyId)}/batches/${encodeURIComponent(deviceId)}`);
  // v2.1.2 (P2): комментарий приведён в соответствие с логикой — 409
  // (промежуточный каталог отсутствует / гонка MKCOL) теперь ЧЕСТНО
  // повторяется ОДИН раз после первого прохода, когда родительские каталоги
  // уже созданы. Повторный 4xx — реальная ошибка, наружу с понятным текстом
  // (раньше 409 молча игнорировался, и каталог мог так и не создаться).
  const conflicted: string[] = [];
  for (const dir of dirs) {
    const res = await transport.request("MKCOL", dir, utf8Bytes(""));
    if (res.status === 201 || res.status === 405) continue;
    if (res.status === 401 || res.status === 403) throw new Error(transportErrorText(res, "Подключение"));
    if (res.status === 409) {
      conflicted.push(dir);
      continue;
    }
    throw new Error(transportErrorText(res, `Создание каталога ${dir}`));
  }
  // Второй проход: только конфликтовавшие каталоги — родители уже на месте.
  for (const dir of conflicted) {
    const res = await transport.request("MKCOL", dir, utf8Bytes(""));
    if (res.status === 201 || res.status === 405) continue;
    if (res.status === 401 || res.status === 403) throw new Error(transportErrorText(res, "Подключение"));
    throw new Error(transportErrorText(res, `Создание каталога ${dir}`));
  }
}

/**
 * Первичное подключение (первое устройство): создаёт семью — familyId,
 * familyKey, каталоги, пишет секреты и конфиг, ставит ВСЕ локальные
 * сущности в outbox (первичный дамп уйдёт первым же sync).
 *
 * v1.7.0: provider="gdrive" — секреты Google (refresh_token + rootFolderId),
 * код подключения несёт provider/rootFolderId/refreshToken (второе устройство
 * работает с той же папкой без ввода пароля Google).
 */
export async function connectNewFamily(deps: ConnectDeps): Promise<{ familyId: string; familyKey: string; connectionCode: string }> {
  const provider = deps.provider ?? "webdav";
  if (provider === "gdrive") {
    if (!deps.gdriveRefreshToken) throw new Error("Нет refresh-токена Google — выполните вход заново");
    if (!deps.resolveRootFolder) throw new Error("Нативный мост v1.7.0 недоступен — обновите приложение");
    // v1.7.1 (P0 ревью v1.7.0): refresh-токен в защищённом хранилище ДО первого
    // запроса — нативный мост читает его при каждом gdriveRequest (UI тоже
    // сохраняет его до connectNewFamily; повторная запись идемпотентна).
    await deps.secrets.set(SECRET_GDRIVE_REFRESH_TOKEN, deps.gdriveRefreshToken);
  }
  await probeTransport(deps.transport);
  // v2.1.2 (P3): суффикс familyId из crypto.getRandomValues вместо
  // Math.random() — криптостойкий идентификатор семьи (символы [0-9a-z]
  // удовлетворяют формату familyId).
  const rnd = new Uint8Array(5);
  crypto.getRandomValues(rnd);
  const familyId = `fam-${Date.now().toString(36)}-${Array.from(rnd)
    .map((b) => b.toString(36).padStart(2, "0"))
    .join("")}`;
  const familyKey = generateFamilyKey();
  const config: SyncConfig = { familyId, webdavLogin: deps.webdavLogin ?? "", label: deps.label, provider };
  if (provider === "gdrive") {
    // v1.7.1 (P0 ревью v1.7.0): порядок критичен — СНАЧАЛА привязываем папку
    // семьи (resolveRootFolder) и сохраняем её fileId, и ТОЛЬКО ПОСЛЕ ЭТОГО
    // ensureDirs. Прежний порядок (ensureDirs до resolveRootFolder при
    // rootFolderId == null) создавал batches/ и pointers/ прямо в КОРНЕ
    // Google Диска: клиент без привязки разыменовывал Kaznachei/<fam>/batches
    // от корня Диска, а не от папки семьи.
    const rootFolderId = await deps.resolveRootFolder!(familyId);
    await deps.secrets.set(SECRET_GDRIVE_ROOT_FOLDER_ID, rootFolderId);
    await ensureDirs(deps.transport, familyId);
    const code = buildConnectionCode({
      v: 1,
      familyId,
      familyKey,
      label: deps.label,
      provider: "gdrive",
      rootFolderId,
      refreshToken: deps.gdriveRefreshToken!,
    });
    await deps.secrets.set(SECRET_FAMILY_KEY, familyKey);
    await saveSyncConfig(deps.db, config, {}, 0);
    await enqueueAllForSync(deps.db);
    return { familyId, familyKey, connectionCode: code };
  }
  await ensureDirs(deps.transport, familyId);
  if (deps.webdavLogin === undefined || deps.webdavPassword === undefined) {
    throw new Error("Для Яндекс.Диска нужны логин и пароль приложения");
  }
  await deps.secrets.set(SECRET_FAMILY_KEY, familyKey);
  await deps.secrets.set(SECRET_WEBDAV_CREDS, credsBase64(deps.webdavLogin, deps.webdavPassword));
  await saveSyncConfig(deps.db, config, {}, 0);
  await enqueueAllForSync(deps.db);
  const code = buildConnectionCode({
    v: 1,
    familyId,
    familyKey,
    webdavLogin: deps.webdavLogin,
    webdavPassword: deps.webdavPassword,
    label: deps.label,
  });
  return { familyId, familyKey, connectionCode: code };
}

/**
 * v1.7.0 (хвост ревью v1.6.1): лимит MAX_ACTIVE_DEVICES проверяется по ДАННЫМ
 * ОБЛАКА (указатели devices + Device-сущности снапшота), а не по локальному
 * пустому STORE.devices: на новом устройстве локальный список пуст, и старая
 * проверка всегда проходила. Отозванные/удалённые устройства отфильтровываются
 * по снапшоту, если он читается; иначе считаем ВСЕ указатели активными (fail-closed).
 * Возвращает число активных ДРУГИХ устройств на облаке.
 */
export async function countCloudActiveDevices(
  transport: SyncTransport,
  familyKey: string,
  familyId: string,
  ownDeviceId: string,
): Promise<number> {
  const dir = familyDir(familyId);
  const listRes = await transport.request("PROPFIND", `${dir}/pointers/`, utf8Bytes(""));
  if (listRes.status === 404) return 0;
  if (listRes.status !== 207 && listRes.status !== 200) {
    throw new Error(transportErrorText(listRes, "Список устройств семьи недоступен"));
  }
  const pointerRels = parsePropfindHrefs(bodyText(listRes))
    .map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p))
    .filter((n) => /^pointers\/[^/]+\.json$/.test(n));
  const others = new Set<string>();
  for (const rel of pointerRels) {
    // v2.1.2 (P2): decodeURIComponent в try/catch — битый (недекодируемый)
    // путь указателя пропускается, как в компактации (A5) и loadOtherPointers.
    // Раньше URIError на «%E0%A4…» ронял весь подсчёт и joinFamily.
    let devId: string;
    try {
      devId = decodeURIComponent(rel.slice("pointers/".length, -".json".length));
    } catch {
      continue;
    }
    if (devId !== ownDeviceId) others.add(devId);
  }
  if (others.size === 0) return 0;
  // Фильтр отозванных по Device-сущностям последнего снапшота (best effort).
  try {
    const rootRes = await transport.request("PROPFIND", `${dir}/`, utf8Bytes(""));
    if (rootRes.status === 207 || rootRes.status === 200) {
      const snapshotNames = parsePropfindHrefs(bodyText(rootRes))
        .map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p))
        .filter((n) => parseSnapshotName(n) !== null);
      const maxSnapshotN = snapshotNames.reduce((acc, n) => Math.max(acc, parseSnapshotName(n) ?? 0), 0);
      if (maxSnapshotN >= 1) {
        const snapRel = snapshotPath(maxSnapshotN);
        const getRes = await transport.request("GET", `${dir}/${snapRel}`);
        if (getRes.status === 200) {
          const text = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(familyId, snapRel));
          const snapshot = parseSnapshotFile(snapRel, text);
          const devices = (snapshot.entities.devices ?? []) as Array<{ id?: string; isRevoked?: boolean; deletedAt?: string | null }>;
          for (const d of devices) {
            if (d.id && (d.isRevoked || d.deletedAt)) others.delete(d.id);
          }
        }
      }
    }
  } catch {
    // не смогли прочитать снапшот — считаем все указатели активными (fail-closed)
  }
  return others.size;
}

/** Подключение по QR/коду (второе и следующие устройства). */
export async function joinFamily(deps: ConnectDeps, code: string): Promise<void> {
  const payload = parseConnectionCode(code);
  await probeTransport(deps.transport);
  await ensureDirs(deps.transport, payload.familyId);
  // v1.7.0 (хвост ревью v1.6.1): лимит устройств — по ДАННЫМ ОБЛАКА
  // (pointers/ + снапшот), ДО сохранения ключа семьи и первого push.
  // (Для gdrive refresh-токен/папка уже сохранены UI — они бесполезны без ключа
  // семьи; ключ и конфиг не пишутся до прохождения лимита.)
  const cloudActive = await countCloudActiveDevices(
    deps.transport,
    payload.familyKey,
    payload.familyId,
    deps.identity.deviceId,
  );
  if (cloudActive >= MAX_ACTIVE_DEVICES) {
    throw new Error(
      `В семье на облаке уже ${cloudActive} активных устройств — лимит ${MAX_ACTIVE_DEVICES}. Отключите неиспользуемое устройство на первом телефоне и попробуйте снова.`,
    );
  }
  // Локальная проверка (per-device guard для уже подключённых устройств).
  const devices = await getAll<{ id?: string; isRevoked?: boolean; deletedAt?: string | null }>(deps.db, STORE.devices);
  const active = devices.filter((d) => !d.deletedAt && !d.isRevoked && d.id !== deps.identity.deviceId).length;
  if (active >= MAX_ACTIVE_DEVICES) {
    throw new Error(
      `В семье уже ${active} активных устройств — лимит ${MAX_ACTIVE_DEVICES}. Отключите неиспользуемое устройство на первом телефоне и попробуйте снова.`,
    );
  }
  await deps.secrets.set(SECRET_FAMILY_KEY, payload.familyKey);
  if (payload.provider === "gdrive") {
    // refresh-токен/папка могли быть сохранены UI до вызова — перезаписываем
    // значениями из кода (источник истины — QR первого устройства).
    await deps.secrets.set(SECRET_GDRIVE_REFRESH_TOKEN, payload.refreshToken!);
    await deps.secrets.set(SECRET_GDRIVE_ROOT_FOLDER_ID, payload.rootFolderId!);
  } else {
    await deps.secrets.set(SECRET_WEBDAV_CREDS, credsBase64(payload.webdavLogin ?? "", payload.webdavPassword ?? ""));
  }
  const config: SyncConfig = {
    familyId: payload.familyId,
    webdavLogin: payload.webdavLogin ?? "",
    label: payload.label,
    provider: payload.provider ?? "webdav",
  };
  await saveSyncConfig(deps.db, config, {}, 0);
  // Сначала PULL (семья адаптирует локальные данные), затем первичный PUSH.
  // v2.1.2 (P1 ревью v2.1.1): статус первого runSync ОБЯЗАТЕЛЬНО проверяется,
  // а снимок локальных записей берётся ДО pull. Раньше ошибка первого pull
  // игнорировалась: enqueueAllForSync ставил в outbox ВСЕ локальные данные
  // (включая family_settings ЭТОГО устройства), и второй sync отправлял их в
  // семью — семейные family_settings и чужие правки молча перезаписывались.
  const prePull = await localEntitySnapshot(deps.db);
  const first = await runSync({ ...deps, config });
  if (first.status !== "ok") {
    throw new Error(
      `Первичная загрузка семьи не удалась${first.error ? `: ${first.error}` : ""}. Данные семьи не изменены — проверьте сеть и повторите подключение.`,
    );
  }
  // В outbox — только уникальные локальные записи (существовали до подключения
  // и не были перезаписаны pull); скачанные из облака повторно не выгружаются.
  await enqueueAllForSync(deps.db, prePull);
  await runSync({ ...deps, config });
}

/**
 * v2.0.0 (B0.1, живой тест v1.8.1): выбор профиля после QR-подключения.
 * Раньше UI молча выбирал локального участника со стандартным именем «Я» —
 * в семье появлялись два участника «Я», и операции невозможно было отличить.
 *
 * Правила:
 *  - если у устройства ещё НЕТ своего участника (только миграционный «Я»),
 *    а в семье есть ДРУГИЕ участники — автоматически никого не выбираем
 *    (selectedId = "__new__"), пользователь вводит имя или выбирает явно;
 *  - локальный участник выбирается автоматически ТОЛЬКО если его имя не «Я»
 *    и оно не конфликтует с чужими именами в семье;
 *  - hint — текст подсказки (или null): пустое имя / дублирующиеся имена.
 */

export const DEFAULT_MEMBER_NAME = "Я";

export interface JoinMemberLike {
  id: string;
  name: string;
}

export interface JoinMemberChoice {
  /** id существующего участника или "__new__" (создать новый профиль). */
  selectedId: string;
  /** Показать подсказку «Задайте разные имена, чтобы отличать операции в ленте». */
  hint: string | null;
}

/** Нормализация имени для сравнения: trim, нижний регистр, ё → е. */
function normName(name: string): string {
  return (name ?? "").trim().toLocaleLowerCase("ru-RU").replaceAll("ё", "е");
}

export function initialJoinMemberChoice(
  familyMembers: readonly JoinMemberLike[],
  localMember: JoinMemberLike | null,
): JoinMemberChoice {
  const others = familyMembers.filter((m) => m.id !== localMember?.id);
  if (localMember && normName(localMember.name) !== normName(DEFAULT_MEMBER_NAME)) {
    // Осмысленное имя (не стандартное «Я») — предлагаем свой профиль сразу.
    const collides = others.some((m) => normName(m.name) === normName(localMember.name));
    return { selectedId: localMember.id, hint: collides ? joinNameHint(familyMembers, localMember.id, "") : null };
  }
  // Локальный «Я» или участника нет: НЕ выбираем молча — пусть введёт имя
  // или выберет существующего участника вручную.
  const hint = familyMembers.length > 0 ? joinNameHint(familyMembers, null, "") : null;
  return { selectedId: "__new__", hint };
}

/**
 * Живая подсказка на экране выбора: null — всё в порядке; иначе текст
 * «Задайте разные имена, чтобы отличать операции в ленте».
 */
export function joinNameHint(
  familyMembers: readonly JoinMemberLike[],
  selectedId: string | null,
  newMemberName: string,
): string | null {
  if (selectedId === "__new__" || selectedId === null) {
    const name = newMemberName.trim();
    if (!name) return "Задайте разные имена, чтобы отличать операции в ленте";
    const collides = familyMembers.some((m) => normName(m.name) === normName(name));
    if (collides) return "Задайте разные имена, чтобы отличать операции в ленте";
    return null;
  }
  const selected = familyMembers.find((m) => m.id === selectedId);
  if (!selected) return null;
  const collides = familyMembers.some((m) => m.id !== selectedId && normName(m.name) === normName(selected.name));
  return collides ? "Задайте разные имена, чтобы отличать операции в ленте" : null;
}

/**
 * v1.6.1: полный Re-pull — сброс acked и snapshotN у ЛОКАЛЬНОГО состояния
 * синка (конфиг семьи и секреты не трогаем). Следующий sync перекачает
 * снапшот и все батчи заново и применит их по LWW.
 */
export async function resetLocalSyncState(db: IDBDatabase): Promise<void> {
  const local = await loadLocalSettings(db);
  if (!local.sync) return;
  await putOne(db, STORE.localSettings, {
    ...local,
    sync: { ...local.sync, acked: {}, snapshotN: 0, lastSyncAt: null, lastOutcome: null },
  });
}

/**
 * Отключение синка на ЭТОМ устройстве: секреты и конфиг стираются, данные остаются.
 * v1.7.0: стираются и секреты Google Диска (refresh_token + папка семьи).
 */
export async function disconnectSync(db: IDBDatabase, secrets: SecretStore): Promise<void> {
  await secrets.delete(SECRET_FAMILY_KEY);
  await secrets.delete(SECRET_WEBDAV_CREDS);
  await secrets.delete(SECRET_GDRIVE_REFRESH_TOKEN);
  await secrets.delete(SECRET_GDRIVE_ROOT_FOLDER_ID);
  const local = await loadLocalSettings(db);
  await putOne(db, STORE.localSettings, {
    ...local,
    sync: undefined,
    syncSecrets: undefined,
  } as LocalDeviceSettings);
}

/**
 * Все сущности синхронизируемых store — в outbox (первичный дамп / bootstrap).
 *
 * v2.1.2 (P1 ревью v2.1.1): опциональный prePull — снимок Map<"store:id", updatedAt>,
 * собранный в joinFamily ДО первого pull. В режиме prePull в outbox ставятся
 * ТОЛЬКО записи, существовавшие локально до подключения и не перезаписанные
 * pull (updatedAt не изменился — в том числе не затянутые tombstone'ом):
 * уникальные локальные данные второго устройства догружаются в семью, а
 * скачанные из облака сущности повторно не выгружаются (раньше
 * enqueueAllForSync после первого runSync ставил в outbox ВСЮ семью).
 */
export async function enqueueAllForSync(db: IDBDatabase, prePull?: ReadonlyMap<string, string>): Promise<number> {
  let count = 0;
  const now = new Date().toISOString();
  const existing = new Set((await outboxEntries(db)).map((e) => `${e.entityType}:${e.entityId}`));
  for (const store of SYNCED_STORES) {
    const items = await getAll<SyncableEntity>(db, store);
    const tx = db.transaction([store, STORE.syncOutbox], "readwrite");
    const outbox = tx.objectStore(STORE.syncOutbox);
    for (const item of items) {
      const src = (item as { source?: unknown }).source;
      if (store === STORE.exchangeRates && src !== "manual") continue;
      const key = `${store}:${item.id}`;
      if (prePull) {
        // Режим joinFamily: только записи, существовавшие ДО pull и НЕ
        // перезаписанные им (pull меняет updatedAt и при записи, и при
        // удалении tombstone'ом — такие записи повторно не выгружаем).
        const before = prePull.get(key);
        if (before === undefined || (item.updatedAt ?? "") !== before) continue;
      }
      if (existing.has(key)) continue;
      outbox.put({ entityType: store, entityId: item.id, updatedAt: item.updatedAt ?? now });
      count += 1;
    }
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  return count;
}

/**
 * Снимок локальных сущностей ДО первого pull в joinFamily: Map<"store:id", updatedAt>
 * для enqueueAllForSync (режим prePull, v2.1.2 — см. комментарий там).
 */
async function localEntitySnapshot(db: IDBDatabase): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const store of SYNCED_STORES) {
    const items = await getAll<SyncableEntity>(db, store);
    for (const item of items) out.set(`${store}:${item.id}`, item.updatedAt ?? "");
  }
  return out;
}

// ---------------------------------------------------------------------------
// runSync
// ---------------------------------------------------------------------------

export type SyncRunStatus = "ok" | "error" | "revoked";

export interface SyncRunResult {
  status: SyncRunStatus;
  pushed: number;
  pulled: number;
  compacted: number;
  driftMs: number | null;
  error?: string;
}

/**
 * Deps цикла синка: креды (webdavLogin/password/label) не нужны — авторизацию
 * нативная сторона берёт из EncryptedSharedPreferences, а конфиг семьи живёт
 * в config (и в LocalDeviceSettings.sync).
 */
export type SyncRunDeps = Omit<ConnectDeps, "webdavLogin" | "webdavPassword" | "label"> & {
  config: SyncConfig;
};

function isSyncable(e: SyncableEntity | undefined): e is SyncableEntity {
  return e !== undefined && typeof (e as { id?: unknown }).id === "string";
}

/**
 * Один цикл синхронизации. Отказ любой сетевой операции → статус "error",
 * локальные данные и outbox не теряются (повтор при следующем sync).
 */
export async function runSync(deps: SyncRunDeps): Promise<SyncRunResult> {
  const { db, secrets, identity, config } = deps;
  const nowIso = deps.nowIso ?? new Date().toISOString();
  // v1.6.1: дрейф часов считаем по HTTP Date сервера WebDAV (заголовок Date
  // отдает нативный мост), а не по createdAt офлайн-батчей (раньше батчи,
  // созданные офлайн месяц назад, давали ложный «дрейф в 30 дней»).
  const rawTransport = deps.transport;
  // Локальное время можно подменить в тестах через deps.nowIso (фиксированные
  // «переведённые часы» устройства); в рантайме всегда Date.now().
  const localNowMs = (): number => (deps.nowIso ? Date.parse(deps.nowIso) : Date.now());
  let lastDate: { serverMs: number; localMs: number } | null = null;
  // v1.7.0: транспорт Google Диска помечает отозванный refresh-токен (invalid_grant).
  let transportRevoked = false;
  const transport: SyncTransport = {
    request: async (method, path, body) => {
      const res = await rawTransport.request(method, path, body);
      if (res.revoked) transportRevoked = true;
      if (typeof res.dateMs === "number" && Number.isFinite(res.dateMs)) {
        lastDate = { serverMs: res.dateMs, localMs: localNowMs() };
      }
      return res;
    },
  };
  const familyKey = await secrets.get(SECRET_FAMILY_KEY);
  if (!familyKey) return { status: "error", pushed: 0, pulled: 0, compacted: 0, driftMs: null, error: "Нет ключа семьи — переподключите синхронизацию" };
  const dir = familyDir(config.familyId);

  const fail = (error: string): SyncRunResult => ({
    // v1.7.0: отозванный Google-доступ (invalid_grant) — тоже "revoked":
    // планировщик останавливается навсегда, как и при отзыве устройства.
    status: transportRevoked ? "revoked" : "error",
    pushed: 0,
    pulled: 0,
    compacted: 0,
    driftMs: null,
    error,
  });

  try {
    // 0. Устройство отозвано? Sync запрещён (T2.6).
    const ownDevice = await getOne<{ isRevoked?: boolean; deletedAt?: string | null }>(db, STORE.devices, identity.deviceId);
    if (ownDevice?.isRevoked || ownDevice?.deletedAt) {
      return { status: "revoked", pushed: 0, pulled: 0, compacted: 0, driftMs: null };
    }
    await ensureDirs(transport, config.familyId, identity.deviceId); // v1.6.1: + batches/<deviceId>

    // 1. PUSH: outbox → immutable-батч (только успешный PUT удаляет outbox).
    let pushed = 0;
    let ownMaxSeq = 0;
    const batchCache = new Map<string, SyncBatch>(); // relativePath → batch
    const entries = await outboxEntries(db);
    if (entries.length > 0) {
      const slice = entries.slice(0, MAX_BATCH_CHANGES);
      const changes: BatchChange[] = [];
      const usedSeqs: number[] = [];
      const seen = new Set<string>(); // дедуп (store:id) внутри батча — берём свежую запись
      for (const entry of slice) {
        usedSeqs.push(entry.seq);
        const dedupKey = `${entry.entityType}:${entry.entityId}`;
        if (seen.has(dedupKey)) continue;
        if (!SYNCED_STORES.includes(entry.entityType as SyncedStore)) continue;
        const entity = await getOne<SyncableEntity>(db, entry.entityType as StoreName, entry.entityId);
        if (!isSyncable(entity)) continue;
        if (!isSyncableEntity(entry.entityType, entity as unknown as Record<string, unknown>)) continue;
        seen.add(dedupKey);
        changes.push({ store: entry.entityType, entity });
      }
      if (changes.length > 0) {
        const batchSeq = slice[0].seq;
        ownMaxSeq = Math.max(ownMaxSeq, ...slice.map((e) => e.seq));
        const batch: SyncBatch = {
          v: 1,
          kind: "batch",
          batchId: String(batchSeq),
          deviceId: identity.deviceId,
          createdAt: nowIso,
          changes,
        };
        const relName = batchPath(identity.deviceId, batchSeq);
        const envelope = await encryptForFamily(familyKey, JSON.stringify(batch), syncAad(config.familyId, relName));
        const putRes = await transport.request("PUT", `${dir}/${relName}`, utf8Bytes(JSON.stringify(envelope)));
        if (putRes.status !== 201 && putRes.status !== 204 && putRes.status !== 200) {
          return fail(transportErrorText(putRes, "Выгрузка изменений"));
        }
        batchCache.set(relName, batch);
        pushed = changes.length;
        await deleteOutboxBySeq(db, usedSeqs);
      } else {
        // Все записи вне синхронизируемых store / удалены жёстко — outbox чистим.
        await deleteOutboxBySeq(db, usedSeqs);
      }
    }

    // 2. PULL: снапшоты (компактация) затем батчи, LWW-merge.
    const local = await loadLocalSettings(db);
    const syncState: LocalSyncState = local.sync ?? {
      enabled: true,
      familyId: config.familyId,
      webdavLogin: config.webdavLogin,
      label: config.label,
      connectedAt: nowIso,
      lastSyncAt: null,
      lastOutcome: null,
      acked: {},
      snapshotN: 0,
    };
    const acked: Record<string, number> = { ...syncState.acked };
    let snapshotN = syncState.snapshotN;
    if (pushed > 0) acked[identity.deviceId] = Math.max(acked[identity.deviceId] ?? 0, ownMaxSeq);

    // 2a. Локальное состояние всех синхронизируемых store (для merge).
    const localByStore = new Map<StoreName, Map<string, SyncableEntity>>();
    for (const store of SYNCED_STORES) {
      const items = await getAll<SyncableEntity>(db, store);
      localByStore.set(store, new Map(items.map((i) => [i.id, i])));
    }
    const winnersByStore = new Map<StoreName, SyncableEntity[]>();
    const addWinner = (store: string, entity: SyncableEntity) => {
      const s = store as StoreName;
      if (!winnersByStore.has(s)) winnersByStore.set(s, []);
      winnersByStore.get(s)!.push(entity);
    };
    const covered: Record<string, number> = {};
    let pulled = 0;

    // 2b. Снапшоты.
    const rootRes = await transport.request("PROPFIND", `${dir}/`, utf8Bytes(""));
    if (rootRes.status !== 207 && rootRes.status !== 200) return fail(transportErrorText(rootRes, "Каталог семьи недоступен"));
    const rootList = parsePropfindHrefs(bodyText(rootRes));
    const snapshotNames = rootList.map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p)).filter((n) => parseSnapshotName(n) !== null);
    const maxSnapshotN = snapshotNames.reduce((acc, n) => Math.max(acc, parseSnapshotName(n) ?? 0), 0);
    if (maxSnapshotN > snapshotN) {
      const snapRel = snapshotPath(maxSnapshotN);
      const getRes = await transport.request("GET", `${dir}/${snapRel}`);
      if (getRes.status !== 200) return fail(transportErrorText(getRes, "Скачивание снапшота"));
      const snapText = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(config.familyId, snapRel));
      const snapshot = parseSnapshotFile(snapRel, snapText);
      for (const [store, entities] of Object.entries(snapshot.entities)) {
        if (!SYNCED_STORES.includes(store as SyncedStore)) continue;
        const localMap = localByStore.get(store as StoreName)!;
        const { toWrite } = mergeRemoteChanges(localMap, entities as SyncableEntity[]);
        for (const e of toWrite) {
          addWinner(store, e);
          // v2.1.2 (P1 ревью v2.1.1): как и в батчах (A1) — локальный контекст
          // обновляет ТОЛЬКО выигравшая запись. Раньше снапшот не обновлял
          // localMap, и следующий нескомпактированный батч (например, 11:00)
          // «выигрывал» у устаревшей локальной копии (10:00) из контекста,
          // затирая свежую запись из снапшота (12:00) уже в самой БД.
          localMap.set(e.id, e);
        }
      }
      Object.assign(covered, snapshot.covered);
      snapshotN = maxSnapshotN;
    }

    // 2c. Батчи других устройств. Depth:1 отдаёт КАТАЛОГИ устройств
    // (batches/<dev>/), поэтому нужен второй PROPFIND на каждый каталог
    // (≤ 10 устройств → ≤ 11 запросов).
    const batchesRes = await transport.request("PROPFIND", `${dir}/batches/`, utf8Bytes(""));
    if (batchesRes.status !== 207 && batchesRes.status !== 200 && batchesRes.status !== 404) {
      return fail(transportErrorText(batchesRes, "Список батчей недоступен"));
    }
    const batchesList = batchesRes.status === 404 ? [] : parsePropfindHrefs(bodyText(batchesRes));
    const batchRels: string[] = [];
    for (const p of batchesList) {
      const rel = p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p;
      if (parseBatchName(rel)) {
        batchRels.push(rel); // файлы лежат прямо в batches/ (фолбэк)
        continue;
      }
      // Каталог устройства batches/<dev> — читаем его содержимое.
      const devDir = /^batches\/([^/]+)$/.exec(rel);
      if (!devDir) continue;
      const subRes = await transport.request("PROPFIND", `${dir}/${rel}/`, utf8Bytes(""));
      if (subRes.status === 404) continue;
      if (subRes.status !== 207 && subRes.status !== 200) {
        return fail(transportErrorText(subRes, `Список батчей устройства ${devDir[1]}`));
      }
      for (const sub of parsePropfindHrefs(bodyText(subRes))) {
        const subRel = sub.startsWith(`${dir}/`) ? sub.slice(dir.length + 1) : sub;
        if (parseBatchName(subRel)) batchRels.push(subRel);
      }
    }
    // v1.6.1 (баг v1.6.0): фильтр СВОИХ / покрытых снапшотом / уже применённых
    // батчей выполняется ДО slice(0, MAX_PULL_BATCHES), иначе при > 300 батчей
    // бюджет pull съедали давно применённые файлы, а СВЕЖИЕ не погружались.
    const pendingRels: string[] = [];
    for (const rel of batchRels) {
      const info = parseBatchName(rel);
      if (!info) continue;
      if (info.deviceId === identity.deviceId) {
        // Свои батчи уже локально применены при записи.
        acked[info.deviceId] = Math.max(acked[info.deviceId] ?? 0, info.seq);
        continue;
      }
      if ((covered[info.deviceId] ?? 0) >= info.seq) continue; // внутри снапшота
      if ((acked[info.deviceId] ?? 0) >= info.seq) continue; // уже применён ранее
      pendingRels.push(rel);
    }
    const sortedRels = sortBatchPaths(pendingRels).slice(0, MAX_PULL_BATCHES);
    for (const rel of sortedRels) {
      const info = parseBatchName(rel)!;
      const getRes = await transport.request("GET", `${dir}/${rel}`);
      if (getRes.status !== 200) return fail(transportErrorText(getRes, `Скачивание ${rel}`));
      const batchText = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(config.familyId, rel));
      const batch = parseBatchFile(rel, batchText);
      batchCache.set(rel, batch);
      const changes = filterBatchChanges(batch.changes);
      for (const c of changes) {
        const localMap = localByStore.get(c.store as StoreName)!;
        const { toWrite } = mergeRemoteChanges(localMap, [c.entity as SyncableEntity]);
        for (const e of toWrite) {
          addWinner(c.store, e);
          // v2.1.0 (A1): локальный контекст обновляет ТОЛЬКО выигравшая запись.
          // Раньше remote-сущность попадала в localMap даже когда проигрывала
          // (toWrite пуст): батч-1 (10:00) затирал свежую локальную правку
          // (12:00) в контексте, и батч-2 (11:00) ложным образом «выигрывал»
          // у подставленной 10:00 — в БД затиралась правка 12:00.
          localMap.set(e.id, e);
        }
      }
      acked[info.deviceId] = Math.max(acked[info.deviceId] ?? 0, info.seq);
      pulled += changes.length;
    }

    // 3. Запись победителей: ОДНА транзакция на все затронутые store (T2.3).
    // v2.1.2 (P2): защита от TOCTOU — между фазой чтения (2a) и записью
    // локальная запись могла измениться (правка пользователя во время
    // сетевого pull). Перед put перечитываем текущую запись и пишем только
    // если записи нет или удалённая выигрывает по LWW (remoteWins) —
    // свежая локальная правка не затирается устаревшим батчем.
    let writtenCount = 0;
    if (winnersByStore.size > 0) {
      const stores = [...winnersByStore.keys()];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction([...stores, STORE.localSettings], "readwrite");
        for (const store of stores) {
          const os = tx.objectStore(store);
          for (const entity of winnersByStore.get(store)!) {
            const getReq = os.get(entity.id);
            getReq.onsuccess = () => {
              const cur = getReq.result as SyncableEntity | undefined;
              if (cur !== undefined && cur !== null && !remoteWins(cur, entity)) return;
              os.put(entity);
              writtenCount += 1;
            };
          }
        }
        const localNow = tx.objectStore(STORE.localSettings).get(local.deviceId);
        localNow.onsuccess = () => {
          const cur = localNow.result as LocalDeviceSettings | undefined;
          if (!cur) return;
          const nextSync: LocalSyncState = {
            ...(cur.sync ?? syncState),
            acked,
            snapshotN,
          };
          tx.objectStore(STORE.localSettings).put({ ...cur, sync: nextSync });
        };
        tx.oncomplete = () => {
          resolve();
          // v2.0.0 (B0.2): pull изменил локальные данные — синхронный сброс
          // кэша снимка транзакций + событие kaznachei-data-changed для вкладок.
          // v2.1.2 (P2): уведомления — только если реально записана хотя бы
          // одна сущность (пустой pull не будит вкладки/виджет/напоминания).
          if (writtenCount > 0) {
            notifyDataChanged();
            // v2.0.0 (T4.2/T4.3): после pull — пороги бюджета 80%/100%,
            // ReminderState и WidgetState (строго локальные снимки).
            try {
              notifyAfterDataChange();
            } catch {
              // уведомления не критичны для целостности синка
            }
          }
        };
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    }

    // 4. Указатель (ack): последняя видимая точка этого устройства (T2.1).
    const pointer: SyncPointer = {
      v: 1,
      kind: "pointer",
      deviceId: identity.deviceId,
      lastSeenAt: nowIso,
      acked,
      snapshotN,
    };
    const pointerRel = pointerPath(identity.deviceId);
    const pointerEnvelope = await encryptForFamily(familyKey, JSON.stringify(pointer), syncAad(config.familyId, pointerRel));
    const putPointerRes = await transport.request("PUT", `${dir}/${pointerRel}`, utf8Bytes(JSON.stringify(pointerEnvelope)));
    if (putPointerRes.status !== 201 && putPointerRes.status !== 204 && putPointerRes.status !== 200) {
      return fail(transportErrorText(putPointerRes, "Запись указателя"));
    }

    // 5. Компактация: батчи, подтверждённые ВСЕМИ активными (не отозванными)
    //    устройствами, сливаются в snapshot-N+1, затем батчи удаляются.
    let compacted = 0;
    if (batchRels.length >= COMPACT_AFTER_BATCHES) {
      const deviceList = (await getAll<{ id: string; isRevoked?: boolean; deletedAt?: string | null }>(db, STORE.devices)).filter(
        (d) => !d.deletedAt && !d.isRevoked,
      );
      // v2.1.0 (A5): статус PROPFIND указателей проверяется — раньше ответ
      // парсился без проверки (при 4xx/битом ответе parsePropfindHrefs получал
      // не XML и кворум ложно проходил или падал на JSON.parse).
      const pointersRes = await transport.request("PROPFIND", `${dir}/pointers/`, utf8Bytes(""));
      if (pointersRes.status !== 207 && pointersRes.status !== 200 && pointersRes.status !== 404) {
        return fail(transportErrorText(pointersRes, "Список указателей недоступен"));
      }
      const pointerRels = pointersRes.status === 404
        ? []
        : parsePropfindHrefs(bodyText(pointersRes))
            .map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p))
            .filter((n) => /^pointers\/[^/]+\.json$/.test(n));
      const others: Record<string, SyncPointer> = {};
      let allPointersRead = true;
      for (const rel of pointerRels) {
        // v2.1.0 (A5): decodeURIComponent в try/catch — битый
        // (недекодируемый) путь указателя не должен ронять весь sync.
        let devId: string;
        try {
          devId = decodeURIComponent(rel.slice("pointers/".length, -".json".length));
        } catch {
          continue;
        }
        if (devId === identity.deviceId) continue;
        const getRes = await transport.request("GET", `${dir}/${rel}`);
        if (getRes.status !== 200) {
          allPointersRead = false;
          break;
        }
        try {
          const text = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(config.familyId, rel));
          const p = parsePointerFile(rel, text);
          others[p.deviceId] = p;
        } catch {
          allPointersRead = false;
          break;
        }
      }
      // Кворум: указатель есть у КАЖДОГО активного устройства (кроме своего — он выше).
      const quorum = deviceList.every((d) => d.id === identity.deviceId || others[d.id] !== undefined);
      const batchInfos = batchRels.map((rel) => parseBatchName(rel)!).filter(Boolean);
      const allAcked =
        quorum &&
        allPointersRead &&
        batchInfos.every((b) =>
          deviceList.every((d) => {
            // v1.6.1 (баг v1.6.0): у компактящего устройства раньше читали
            // acked[d.id] (максимум СВОИХ записанных батчей) вместо
            // acked[b.deviceId] (до какой seq батчей АВТОРА d применил).
            // Когда батчи писали ОБА устройства — кворум проходил ложно.
            const a = d.id === identity.deviceId ? acked[b.deviceId] ?? 0 : others[d.id]?.acked[b.deviceId] ?? 0;
            return a >= b.seq;
          }),
        );
      let prevCovered: Record<string, number> = {};
      if (allAcked) {
        const maxExistingN = Math.max(maxSnapshotN, snapshotN);
        const nextN = maxExistingN + 1;
        const snapRel = snapshotPath(nextN);
        // v2.1.0 (A5): гонка компактации двух устройств — перед PUT повторно
        // проверяем, что snapshot-nextN ещё не записал соперник. Если уже
        // записан (200/207) — компактация откладывается на следующий цикл:
        // батчи остаются на месте, повторное слияние не теряет данные.
        const checkSnapRes = await transport.request("GET", `${dir}/${snapRel}`);
        const snapTaken = checkSnapRes.status === 200 || checkSnapRes.status === 207;
        if (checkSnapRes.status !== 404 && !snapTaken) {
          return fail(transportErrorText(checkSnapRes, "Проверка снапшота перед записью"));
        }
        if (!snapTaken) {
          // Слитый итог: по каждому (store,id) — победитель по updatedAt/deviceId.
          const merged = new Map<string, SyncableEntity>();
          // v1.6.1 (баг v1.6.0): сначала подмешиваем сущности ПРЕДЫДУЩЕГО
          // snapshot-N. Без цепочки snapshot-(N+1) собирался только из свежих
          // батчей — после ВТОРОЙ компактации всё, что вошло в snapshot-1, но
          // не переписывалось батчами позже, исчезало для новых устройств.
          if (maxExistingN >= 1) {
            const prevRel = snapshotPath(maxExistingN);
            const prevRes = await transport.request("GET", `${dir}/${prevRel}`);
            if (prevRes.status !== 200) return fail(transportErrorText(prevRes, "Скачивание предыдущего снапшота"));
            const prevText = await decryptFromFamily(familyKey, JSON.parse(bodyText(prevRes)), syncAad(config.familyId, prevRel));
            const prevSnap = parseSnapshotFile(prevRel, prevText);
            for (const [store, entities] of Object.entries(prevSnap.entities)) {
              if (!SYNCED_STORES.includes(store as SyncedStore)) continue;
              for (const e of entities as SyncableEntity[]) merged.set(`${store}:${e.id}`, e);
            }
            prevCovered = { ...prevSnap.covered };
          }
          for (const rel of batchRels) {
            let batch = batchCache.get(rel);
            if (!batch) {
              const getRes = await transport.request("GET", `${dir}/${rel}`);
              if (getRes.status !== 200) return fail(transportErrorText(getRes, `Скачивание ${rel} (компактация)`));
              const text = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(config.familyId, rel));
              batch = parseBatchFile(rel, text);
            }
            for (const c of filterBatchChanges(batch.changes)) {
              const e = c.entity as SyncableEntity;
              const prev = merged.get(`${c.store}:${e.id}`);
              // Тот же LWW, что и в merge.ts (tombstone-aware), — единая семантика.
              if (!prev || remoteWins(prev, e)) merged.set(`${c.store}:${e.id}`, e);
            }
          }
          const entities: Record<string, SyncableEntity[]> = {};
          for (const [key, entity] of merged) {
            const store = key.slice(0, key.lastIndexOf(":"));
            (entities[store] ??= []).push(entity);
          }
          // v1.6.1: covered наследуется от предыдущего снапшота (старые батчи
          // удалены — их seq всё ещё должны считаться «покрытыми» у новых устройств).
          const coveredAll: Record<string, number> = { ...prevCovered };
          for (const b of batchInfos) coveredAll[b.deviceId] = Math.max(coveredAll[b.deviceId] ?? 0, b.seq);
          const snapshot = { v: 1 as const, kind: "snapshot" as const, snapshotN: nextN, createdAt: nowIso, covered: coveredAll, entities };
          const envelope = await encryptForFamily(familyKey, JSON.stringify(snapshot), syncAad(config.familyId, snapRel));
          const putSnapRes = await transport.request("PUT", `${dir}/${snapRel}`, utf8Bytes(JSON.stringify(envelope)));
          if (putSnapRes.status !== 201 && putSnapRes.status !== 204 && putSnapRes.status !== 200) {
            return fail(transportErrorText(putSnapRes, "Сохранение снапшота"));
          }
          snapshotN = nextN;
          // v2.1.0 (A5): удаляем устаревшие snapshot-K.json (K < nextN) — новый
          // снапшот покрывает всё их содержимое. Чистка не критична: неудачное
          // удаление повторится при следующей компактации.
          try {
            const afterRes = await transport.request("PROPFIND", `${dir}/`, utf8Bytes(""));
            if (afterRes.status === 207 || afterRes.status === 200) {
              const staleSnaps = parsePropfindHrefs(bodyText(afterRes))
                .map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p))
                .map((n) => ({ n, k: parseSnapshotName(n) }))
                .filter((x): x is { n: string; k: number } => x.k !== null && x.k < nextN);
              for (const s of staleSnaps) {
                await transport.request("DELETE", `${dir}/${s.n}`);
              }
            }
          } catch {
            // чистка старых снапшотов не влияет на целостность синка
          }
          // Удаление подтверждённых батчей (лимит 200 за цикл — остальное на следующий раз).
          for (const rel of sortBatchPaths(batchRels).slice(0, 200)) {
            const delRes = await transport.request("DELETE", `${dir}/${rel}`);
            if (delRes.status === 204 || delRes.status === 200 || delRes.status === 404) compacted += 1;
          }
          await new Promise<void>((resolve, reject) => {
            const tx = db.transaction([STORE.localSettings], "readwrite");
            const getReq = tx.objectStore(STORE.localSettings).get(local.deviceId);
            getReq.onsuccess = () => {
              const cur = getReq.result as LocalDeviceSettings | undefined;
              if (!cur) return;
              tx.objectStore(STORE.localSettings).put({
                ...cur,
                sync: { ...(cur.sync ?? syncState), acked, snapshotN },
              });
            };
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          });
        }
      }
    }

    // 6. Итог: lastSyncAt/lastOutcome (T2.6) + дрейф часов (T2.7).
    // v1.6.1: дрейф = HTTP Date сервера − локальное время момента ответа.
    // Порог прежний (120 с): в пределах порога — null (без предупреждения).
    let driftMs: number | null = null;
    if (lastDate) {
      const raw = lastDate.serverMs - lastDate.localMs;
      driftMs = Math.abs(raw) > 120_000 ? raw : null;
    }
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE.localSettings], "readwrite");
      const getReq = tx.objectStore(STORE.localSettings).get(local.deviceId);
      getReq.onsuccess = () => {
        const cur = getReq.result as LocalDeviceSettings | undefined;
        if (!cur) return;
        const prev = cur.sync ?? syncState;
        tx.objectStore(STORE.localSettings).put({
          ...cur,
          sync: { ...prev, acked, snapshotN, lastSyncAt: nowIso, lastOutcome: { at: nowIso, ok: true, pushed, pulled, compacted, driftMs } },
        });
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    // v2.1.0 (A2): повторный dispatch «kaznachei-data-changed» после pull убран —
    // tx.oncomplete выше уже вызывает notifyDataChanged() (событие + реестр
    // слушателей). Дублированное событие гоняло лишний цикл синка: pull →
    // событие → scheduler.notifyChange() → pull, и т.д.
    return { status: "ok", pushed, pulled, compacted, driftMs };
  } catch (e) {
    return fail(e instanceof Error ? e.message : "Неизвестная ошибка синхронизации");
  }
}

/** Краткая сводка указателей других устройств (для экрана «Устройства», T2.6). */
export async function loadOtherPointers(transport: SyncTransport, familyKey: string, familyId: string, ownDeviceId: string): Promise<SyncPointer[]> {
  const dir = familyDir(familyId);
  const out: SyncPointer[] = [];
  const pointerRels = parsePropfindHrefs(bodyText(await transport.request("PROPFIND", `${dir}/pointers/`, utf8Bytes(""))))
    .map((p) => (p.startsWith(`${dir}/`) ? p.slice(dir.length + 1) : p))
    .filter((n) => /^pointers\/[^/]+\.json$/.test(n));
  for (const rel of pointerRels) {
    // v2.1.0 (A5): decodeURIComponent в try/catch — битый путь не роняет экран.
    let devId: string;
    try {
      devId = decodeURIComponent(rel.slice("pointers/".length, -".json".length));
    } catch {
      continue;
    }
    if (devId === ownDeviceId) continue;
    const getRes = await transport.request("GET", `${dir}/${rel}`);
    if (getRes.status !== 200) continue;
    try {
      const text = await decryptFromFamily(familyKey, JSON.parse(bodyText(getRes)), syncAad(familyId, rel));
      out.push(parsePointerFile(rel, text));
    } catch {
      // битый/чужой указатель — пропускаем (не блокируем экран)
    }
  }
  return out;
}

/** Реестр типов для тестов: выгрузка сущности через repo-тип (не используется в рантайме). */
export type { SyncOutboxItem as SyncOutboxItemType };
export { padSeq };
