/**
 * JSON v2 бэкап/восстановление (T1.7.2/T1.7.3).
 *
 * Формат: { schemaVersion: 2, exportedAt, appVersion, sha256, data: {...} }
 *  - data включает ВСЕ синхронизируемые таблицы (Member, Device, FamilySettings,
 *    Account, Category, Tag, Transaction, RecurringRule, Budget, Goal, Debt,
 *    DebtPayment, ручные ExchangeRate) + локальные templates/import_batches;
 *  - sha256 = SHA-256 канонического JSON блока data (стабильный порядок ключей);
 *  - восстановление: валидация zod, проверка sha256, ОБЯЗАТЕЛЬНЫЙ автобэкап
 *    текущего состояния (сохраняется в Downloads ДО начала записи), режимы
 *    «Заменить всё» и «Объединить (LWW merge)».
 *
 * v1.5.1 (ревизия):
 *  - строгие zod-схемы для КАЖДОЙ таблицы вместо z.array(z.unknown()) — битые
 *    записи с валидным sha256 больше не проходят восстановление;
 *  - Transaction.amountMinor строго > 0 (схема v2: суммы положительные);
 *  - режим replace выполняется ОДНОЙ readwrite-транзакцией (очистка + запись):
 *    сбой посреди восстановления не оставляет БД наполовину очищенной;
 *  - автобэкап можно передать уже собранным (UI сохраняет файл до записи).
 */
import { z } from "zod";
import { STORE, StoreName, getAll, notifyDataChanged, putMany, putManyWithOutbox, putOne } from "@/db/db";
import { FamilySettings, LocalDeviceSettings } from "@/db/schema";
import { APP_VERSION } from "./updates";
// v2.1.0 (A7): LWW-правило переиспользуется из sync/merge — tombstone-aware
// (эффективное время tombstone = max(updatedAt, deletedAt), старая запись
// не воскрешает tombstone). v2.1.1: effectiveUpdatedAt — для outbox-меток merge.
import { remoteWins as mergeRemoteWins, effectiveUpdatedAt, type MergeableEntity } from "./sync/merge";

/** Синхронизируемые store в порядке записи (exchange_rates — только manual). */
const SYNC_STORE_KEYS = [
  STORE.members,
  STORE.devices,
  STORE.familySettings,
  STORE.accounts,
  STORE.categories,
  STORE.tags,
  STORE.transactions,
  STORE.recurringRules,
  STORE.budgets,
  STORE.goals,
  STORE.debts,
  STORE.debtPayments,
] as const;

const LOCAL_STORE_KEYS = [STORE.templates, STORE.importBatches] as const;

// ----------------------------- Канонический JSON -----------------------------

/** Стабильная сериализация: ключи отсортированы на любом уровне вложенности. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface BackupData {
  [key: string]: unknown[];
}

export interface BackupPayload {
  schemaVersion: 2;
  exportedAt: string;
  appVersion: string;
  sha256: string;
  data: BackupData;
}

// ----------------------------- Сборка -----------------------------

/** Собирает data-блок бэкапа из открытой БД (exchange_rates — только manual). */
export async function collectBackupData(db: IDBDatabase): Promise<BackupData> {
  const data: BackupData = {};
  for (const store of SYNC_STORE_KEYS) {
    const items = await getAll<Record<string, unknown>>(db, store);
    data[store] = items;
  }
  const rates = await getAll<Record<string, unknown>>(db, STORE.exchangeRates);
  data[STORE.exchangeRates] = rates.filter((r) => r.source === "manual"); // auto — локальный кэш, НЕ синкается
  for (const store of LOCAL_STORE_KEYS) {
    data[store] = await getAll<Record<string, unknown>>(db, store);
  }
  return data;
}

/** Полный бэкап-JSON v2 (со sha256 блока data). */
export async function buildBackupJson(db: IDBDatabase, appVersion = APP_VERSION): Promise<string> {
  const data = await collectBackupData(db);
  const sha256 = await sha256Hex(canonicalJson(data));
  const payload: BackupPayload = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    appVersion,
    sha256,
    data,
  };
  return JSON.stringify(payload, null, 2);
}

// ----------------------------- Валидация (zod) -----------------------------
// v1.5.1: у каждой таблицы — своя схема по обязательным полям схемы v2.
// Прочие поля — passthrough: бэкапы будущих версий не отклоняются.

const hex64 = /^[0-9a-fA-F]{64}$/;
const dateIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const currency = z.string().min(3);
const intAmount = z.number().int();

const entitySchema = z.object({
  id: z.string().min(1),
  updatedAt: z.string().min(1),
}).passthrough();

const memberEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  color: z.string().min(1),
  avatarInitial: z.string().min(1),
}).passthrough();

const deviceEntitySchema = entitySchema.extend({
  memberId: z.string().min(1),
  platform: z.enum(["android", "web"]),
}).passthrough();

const accountEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  type: z.enum(["cash", "debit", "credit", "savings", "debt"]),
  currency,
  initialBalanceMinor: intAmount,
}).passthrough();

const categoryEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  type: z.enum(["income", "expense"]),
}).passthrough();

const tagEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  color: z.string().min(1),
}).passthrough();

const transactionEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(), // v1.5.1: было без .positive()
  currency,
  baseCurrencyCode: currency,
  accountId: z.string().min(1), // ТЗ: accountId обязателен всегда
  date: dateIso,
}).passthrough();

const recurringRuleEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(),
  currency,
  accountId: z.string().min(1),
  frequency: z.enum(["daily", "weekly", "monthly", "yearly"]),
  interval: intAmount.min(1),
  startDate: dateIso,
}).passthrough();

const budgetEntitySchema = entitySchema.extend({
  categoryId: z.string().min(1),
  amountMinor: intAmount.positive(),
  currency,
  periodStartDay: intAmount.min(1).max(28),
  monthKey: z.string().regex(/^\d{4}-\d{2}$/),
  rolloverEnabled: z.boolean(),
  isLocked: z.boolean(),
}).passthrough();

const goalEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  targetMinor: intAmount,
  currency,
}).passthrough();

const debtEntitySchema = entitySchema.extend({
  direction: z.enum(["i_owe", "owed_to_me"]),
  counterparty: z.string().min(1),
  principalMinor: intAmount,
  currency,
}).passthrough();

const debtPaymentEntitySchema = entitySchema.extend({
  debtId: z.string().min(1),
  kind: z.enum(["repayment", "increase"]),
  amountMinor: intAmount,
  date: dateIso,
}).passthrough();

const exchangeRateEntitySchema = entitySchema.extend({
  fromCurrency: currency,
  toCurrency: currency,
  rate: z.number().positive(),
  source: z.enum(["auto", "manual"]),
}).passthrough();

const templateEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(),
  currency,
  // accountId может быть пустым у шаблонов, импортированных из v1.4.x
  // («Без счёта» существовало в v1.4.0) — строгость только для v2-таблиц.
  accountId: z.string(),
}).passthrough();

const importBatchEntitySchema = entitySchema.extend({
  importedAt: z.string().min(1),
  filename: z.string().min(1),
}).passthrough();

const familySettingsSchema = entitySchema.extend({
  baseCurrency: currency,
  budgetPeriodStartDay: intAmount.min(1).max(28),
}).passthrough();

const backupSchema = z.object({
  schemaVersion: z.literal(2),
  exportedAt: z.string().min(1),
  appVersion: z.string().min(1),
  sha256: z.string().regex(hex64),
  data: z.object({
    members: z.array(memberEntitySchema).optional(),
    devices: z.array(deviceEntitySchema).optional(),
    family_settings: z.array(familySettingsSchema).max(1).optional(),
    accounts: z.array(accountEntitySchema).optional(),
    categories: z.array(categoryEntitySchema).optional(),
    tags: z.array(tagEntitySchema).optional(),
    transactions: z.array(transactionEntitySchema).optional(),
    recurring_rules: z.array(recurringRuleEntitySchema).optional(),
    budgets: z.array(budgetEntitySchema).optional(),
    goals: z.array(goalEntitySchema).optional(),
    debts: z.array(debtEntitySchema).optional(),
    debt_payments: z.array(debtPaymentEntitySchema).optional(),
    exchange_rates: z.array(exchangeRateEntitySchema).optional(),
    templates: z.array(templateEntitySchema).optional(),
    import_batches: z.array(importBatchEntitySchema).optional(),
  }).passthrough(),
});

export interface ParsedBackup {
  payload: BackupPayload;
  /** recomputedSha256 === payload.sha256 (проверка целостности). */
  integrityOk: boolean;
  recomputedSha256: string;
}

/** v2.1.0 (A7): максимум распарсиваемого JSON — 50 МБ (защита от OOM-краха
 * вкладки при восстановлении случайно выбранного файла-гиганта). */
export const MAX_BACKUP_JSON_BYTES = 50 * 1024 * 1024;

/** Разбор и валидация файла бэкапа. Бросает Error с понятным текстом. */
export async function parseBackup(text: string): Promise<ParsedBackup> {
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > MAX_BACKUP_JSON_BYTES) {
    throw new Error(`Файл слишком большой (${Math.round(byteLength / (1024 * 1024))} МБ) — максимум ${Math.round(MAX_BACKUP_JSON_BYTES / (1024 * 1024))} МБ`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Файл не является корректным JSON");
  }
  const parsed = backupSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(
      `Бэкап не прошёл валидацию: ${first ? `${first.path.join(".") || "корень"} — ${first.message}` : "неверная структура"}`,
    );
  }
  const payload = parsed.data as unknown as BackupPayload;
  const recomputed = await sha256Hex(canonicalJson(payload.data));
  const integrityOk = recomputed === payload.sha256.toLowerCase();
  return { payload, integrityOk, recomputedSha256: recomputed };
}

// ----------------------------- Восстановление -----------------------------

export type RestoreMode = "replace" | "merge";

export interface RestoreResult {
  mode: RestoreMode;
  /** Автобэкап текущего состояния (JSON, сделан ДО любых изменений). */
  autoBackupJson: string;
  written: number;
}

/**
 * LWW-правило для «Объединить» — переиспользовано из sync/merge.ts (v2.1.0, A7):
 * tombstone-aware (эффективное время tombstone = max(updatedAt, deletedAt)),
 * та же семантика, что и в синке. Локальная копия удалена.
 */

/**
 * Восстановление бэкапа. Автобэкап текущего состояния делается ДО изменений
 * (v1.5.1: его можно передать уже собранным — prebuiltAutoBackup, чтобы UI
 * сохранил файл в Downloads до начала записи) и возвращается вызывающему.
 * Текущее LocalDeviceSettings не перезаписывается: deviceId устройства и
 * настройки темы/локали сохраняются (identity устройства важнее бэкапа).
 *
 * v1.6.0: identity (deviceId/authorId текущего устройства) подставляется в
 * fallback family_settings, когда в бэкапе «Заменить всё» нет family_settings:
 * пустые строки ломали SyncableEntity-метаданные (не валидны как FK Member.id /
 * Device.id при синке Этапа 2). identity передаёт UI из RepoContext.
 */
export async function restoreBackup(
  db: IDBDatabase,
  payload: BackupPayload,
  mode: RestoreMode,
  prebuiltAutoBackup?: string,
  identity?: { deviceId: string; authorId: string },
): Promise<RestoreResult> {
  const autoBackupJson = prebuiltAutoBackup ?? (await buildBackupJson(db));
  const data = payload.data;
  const allStores: StoreName[] = [
    ...SYNC_STORE_KEYS,
    STORE.exchangeRates,
    ...LOCAL_STORE_KEYS,
  ];

  if (mode === "replace") {
    // Заменить всё (v1.5.1: ОДНА readwrite-транзакция на очистку и запись —
    // сбой посреди восстановления больше не оставляет БД наполовину
    // очищенной; раньше каждый store чистился/писался своей транзакцией).
    //
    // v2.1.2 (P1 ревью v2.1.1) — ПОЛИТИКА при активной синхронизации:
    // «Заменить всё» восстанавливает ЛОКАЛЬНЫЙ набор данных, не связанный
    // с семейным облаком, поэтому синхронизация ЯВНО отключается (как
    // disconnectSync: sync = undefined, syncSecrets = undefined), а
    // sync_outbox очищается. Восстановленные данные НЕ ставятся в outbox —
    // иначе первый же sync молча перезаписал бы семейные данные бэкапом
    // (в том числе семейные family_settings со старыми acked/snapshotN).
    // UI предупреждает об отключении синка до запуска (settings.tsx).
    // local_device_settings в остальном сохраняется: deviceId, ПИН, тема.
    // family_settings при отсутствии в бэкапе пишется дефолт с identity —
    // loadFamilySettings() после replace не падает; localSettings пишется
    // в той же транзакции — loadLocalSettings() не падает.
    // v2.1.2 (P1): чтение localSettings толерантно к «сырой» БД без
    // ensureMigrated (restoreBackup может вызываться в тестах и до
    // инициализации) — нет записи → синхронизация считается выключенной.
    const locals = await getAll<LocalDeviceSettings>(db, STORE.localSettings);
    const local = locals[0];
    const syncWasEnabled = local?.sync?.enabled === true;
    const storesInTx: StoreName[] = [...allStores, STORE.syncOutbox, STORE.localSettings];
    const fsItems = (data[STORE.familySettings] ?? []) as FamilySettings[];
    let written = 0;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storesInTx, "readwrite");
      const os = (store: StoreName) => tx.objectStore(store);
      for (const store of storesInTx) {
        // local_device_settings НЕ очищается (identity, ПИН, тема) —
        // очищаются только данные и outbox.
        if (store !== STORE.localSettings) os(store).clear();
      }
      for (const store of allStores) {
        const items = (data[store] ?? []) as Record<string, unknown>[];
        for (const item of items) os(store).put(item);
        written += items.length;
      }
      // family_settings singleton: если в бэкапе отсутствует — пишем дефолт,
      // чтобы loadFamilySettings не падал.
      if (fsItems.length === 0) {
        os(STORE.familySettings).put({
          id: "family_settings",
          baseCurrency: "RUB",
          budgetPeriodStartDay: 1,
          defaultScopeFilter: "shared_and_mine",
          updatedAt: new Date().toISOString(),
          deletedAt: null,
          // v1.6.0: из текущего контекста устройства вместо пустых строк
          // (пустые deviceId/authorId не валидны при синке Этапа 2).
          deviceId: identity?.deviceId ?? "",
          authorId: identity?.authorId ?? "",
        } satisfies FamilySettings);
        written += 1;
      }
      // v2.1.2 (P1): replace при активной синхронизации отключает её
      // (политика выше). Если sync уже выключен/отсутствует —
      // localSettings не трогаем.
      if (syncWasEnabled) {
        const localReq = os(STORE.localSettings).get(local.deviceId);
        localReq.onsuccess = () => {
          const cur = localReq.result as LocalDeviceSettings | undefined;
          if (!cur) return;
          os(STORE.localSettings).put({
            ...cur,
            sync: undefined,
            syncSecrets: undefined,
          } as LocalDeviceSettings);
        };
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    // v2.1.2 (P1): после replace гарантируем запись ТЕКУЩЕГО устройства в
    // STORE.devices — бэкап мог быть сделан на другом устройстве, и без
    // записи устройство исчезало со вкладки «Устройства». Запись идёт мимо
    // outbox (sync уже отключён — ничего не выгружаем); метка/участник
    // обновятся UI при повторном подключении к семье.
    if (identity?.deviceId) {
      const devices = await getAll<{ id?: string }>(db, STORE.devices);
      if (!devices.some((d) => d.id === identity.deviceId)) {
        const nowIso = new Date().toISOString();
        await putOne(db, STORE.devices, {
          id: identity.deviceId,
          memberId: identity.authorId ?? "",
          label: "Устройство",
          // platform без navigator: в домене мост недоступен — платформу
          // уточнит saveDevice при повторном подключении (sync.tsx).
          platform: "web",
          lastSeenAt: nowIso,
          isRevoked: false,
          updatedAt: nowIso,
          deletedAt: null,
        });
      }
    }
    // v2.1.0 (A7): replace пишет store напрямую мимо putMany/putWithOutbox —
    // без события вкладки и кэш снимка транзакций оставались на старых данных.
    notifyDataChanged();
    return { mode, autoBackupJson, written };
  }

  // Объединить (LWW merge): по id, побеждает свежий updatedAt (ничья — больший deviceId);
  // v2.1.0 (A7): tombstone-aware правило из sync/merge.ts + запись через sync_outbox,
  // иначе объединённые из бэкапа записи не уезжали на другие устройства при синке.
  // v2.1.1: ЛОКАЛЬНЫЕ store (templates, import_batches) НЕ синхронизируются —
  // пишутся putMany мимо sync_outbox (раньше в outbox попадали entityType, которых
  // нет в pull-протоколе, и очередь не опустошалась до конца); для синхронизируемых
  // store метка outbox — effectiveUpdatedAt (tombstone-удаление не перекрывается
  // старым updatedAt при разрешении очереди).
  let written = 0;
  const localStores = new Set<string>(LOCAL_STORE_KEYS);
  for (const store of allStores) {
    const remoteItems = (data[store] ?? []) as Record<string, unknown>[];
    if (remoteItems.length === 0) continue;
    const localItems = await getAll<Record<string, unknown>>(db, store);
    const localById = new Map(localItems.map((item) => [String(item.id), item]));
    const winners: Record<string, unknown>[] = [];
    for (const remote of remoteItems) {
      const id = String(remote.id);
      const local = localById.get(id);
      // Локальной записи нет — remote побеждает (как и раньше).
      if (!local || mergeRemoteWins(local as never, remote as never)) {
        winners.push(remote);
      }
    }
    if (winners.length > 0) {
      if (localStores.has(store)) {
        await putMany(db, store, winners);
      } else {
        await putManyWithOutbox(db, store, winners, (item) => {
          const t = effectiveUpdatedAt(item as unknown as MergeableEntity);
          return typeof t === "string" && t.length > 0 ? t : new Date().toISOString();
        });
      }
      written += winners.length;
    }
  }
  return { mode, autoBackupJson, written };
}

// --------------------- Упрощённый дамп v2 (v1.4.1) ---------------------

/**
 * Упрощённый дамп v2 (кнопка «Импорт JSON» в settings.tsx, формат v1.4.1):
 * { version: 2, data: {...} } без sha256. v2.1.1 (остаток A8): валидация и
 * запись вынесены из settings.tsx в домен — покрываются регресс-тестами.
 */

/** Ключевые массивы, БЕЗ которых файл — не дамп v2 ({"version":2,"data":{}} отклоняется). */
export const LEGACY_V2_REQUIRED_KEYS = ["accounts", "categories", "transactions"] as const;

/** Все импортируемые ключи дампа (обязательные + необязательные). */
const LEGACY_V2_ENTITY_KEYS = [
  ...LEGACY_V2_REQUIRED_KEYS,
  "recurring_rules",
  "budgets",
  "templates",
  "members",
  "devices",
  "family_settings",
] as const;

/** Осиротевшие таблицы: очищаются той же транзакцией (импорт заменяет ВСЁ). */
const LEGACY_V2_ORPHAN_STORES: StoreName[] = [
  STORE.goals,
  STORE.debts,
  STORE.debtPayments,
  STORE.exchangeRates,
  STORE.importBatches,
];

/**
 * Валидация блока data упрощённого дампа v2 ДО любых изменений БД.
 * Бросает Error с понятным текстом; БД не трогается.
 */
export function validateLegacyV2DumpData(data: unknown): void {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("блок «data» должен быть объектом");
  }
  const d = data as Record<string, unknown>;
  // v2.1.1: {"version":2,"data":{}} отклоняется — раньше считался валидным
  // «пустым» дампом и после подтверждения очищал всю базу.
  for (const key of LEGACY_V2_REQUIRED_KEYS) {
    if (!Array.isArray(d[key])) {
      throw new Error(`в файле нет массива «${key}» — это не дамп v2`);
    }
  }
  for (const key of LEGACY_V2_ENTITY_KEYS) {
    const items = d[key];
    if (items === undefined) continue; // необязательные массивы можно не указывать
    if (!Array.isArray(items)) throw new Error(`«${key}» в файле не массив`);
    for (const item of items) {
      const id = (item as { id?: unknown } | null)?.id;
      if (typeof item !== "object" || item === null || typeof id !== "string" || id.length === 0) {
        throw new Error(`«${key}»: запись без непустого id`);
      }
    }
  }
  const tags = d.tags;
  if (tags !== undefined && !Array.isArray(tags)) {
    throw new Error("поле «tags» в файле не массив");
  }
}

/**
 * Запись упрощённого дампа v2 ОДНОЙ readwrite-транзакцией (v2.1.1, остаток A8):
 * очистка ВСЕХ таблиц данных — включая осиротевшие goals/debts/debt_payments/
 * exchange_rates/import_batches, раньше остававшиеся от старой базы, — и запись
 * импортируемых массивов. local_device_settings не трогается (deviceId, ПИН и
 * настройки блокировки переживают импорт). Если family_settings в дампе нет —
 * пишется дефолт с identity текущего устройства (как у restoreBackup replace),
 * чтобы loadFamilySettings не падал. Возвращает число записанных записей.
 */
export async function restoreLegacyV2Dump(
  db: IDBDatabase,
  data: Record<string, unknown>,
  identity?: { deviceId: string; authorId: string },
): Promise<number> {
  const arrays: Array<[StoreName, unknown[]]> = [
    [STORE.members, (data.members as unknown[] | undefined) ?? []],
    [STORE.devices, (data.devices as unknown[] | undefined) ?? []],
    [STORE.familySettings, (data.family_settings as unknown[] | undefined) ?? []],
    [STORE.accounts, (data.accounts as unknown[] | undefined) ?? []],
    [STORE.categories, (data.categories as unknown[] | undefined) ?? []],
    [STORE.transactions, (data.transactions as unknown[] | undefined) ?? []],
    [STORE.recurringRules, (data.recurring_rules as unknown[] | undefined) ?? []],
    [STORE.budgets, (data.budgets as unknown[] | undefined) ?? []],
    [STORE.templates, (data.templates as unknown[] | undefined) ?? []],
  ];
  const tagsArray = data.tags;
  const storesInTx: StoreName[] = [
    ...arrays.map(([s]) => s),
    STORE.tags,
    ...LEGACY_V2_ORPHAN_STORES,
    STORE.syncOutbox,
  ];
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(storesInTx, "readwrite");
    const os = (s: StoreName) => tx.objectStore(s);
    for (const s of storesInTx) os(s).clear();
    for (const [s, items] of arrays) {
      for (const item of items as Record<string, unknown>[]) os(s).put(item);
    }
    if (Array.isArray(tagsArray)) {
      for (const item of tagsArray as Record<string, unknown>[]) os(STORE.tags).put(item);
    }
    const fsItems = (data.family_settings as unknown[] | undefined) ?? [];
    if (fsItems.length === 0) {
      os(STORE.familySettings).put({
        id: "family_settings",
        baseCurrency: "RUB",
        budgetPeriodStartDay: 1,
        defaultScopeFilter: "shared_and_mine",
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        deviceId: identity?.deviceId ?? "",
        authorId: identity?.authorId ?? "",
      } satisfies FamilySettings);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  // v2.1.0 (A8): событие для вкладок и кэша снимка транзакций.
  notifyDataChanged();
  const tagsCount = Array.isArray(tagsArray) ? (tagsArray as unknown[]).length : 0;
  const fsItems = (data.family_settings as unknown[] | undefined) ?? [];
  // fallback family_settings тоже запись.
  return arrays.reduce((n, [, items]) => n + items.length, 0) + tagsCount + (fsItems.length === 0 ? 1 : 0);
}
