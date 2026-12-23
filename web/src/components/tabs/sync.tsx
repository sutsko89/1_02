"use client";

/**
 * «Семья и синхронизация» (Этап 2, T2.1–T2.6): подключение Яндекс.Диска,
 * создание семейной группы, подключение второго устройства по QR/коду,
 * статус синхронизации (T2.6), управление устройствами и профилями (T2.4).
 *
 * Без жаргона: «пароль приложения Яндекса» — пошаговая инструкция на экране
 * (T2.5: первое устройство подключается за ~1 минуту).
 * QR/код подключения содержит пароль приложения — показывается только по
 * нажатию, скрывается при сворачивании приложения и предупреждает, что код
 * нельзя пересылать в открытых чатах.
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { createContext, useContext } from "react";
import { confirmRequest, toast } from "@/components/feedback";
import { Device, Member } from "@/db/schema";
import { getBridge } from "@/domain/bridge";
import { createGdriveBridgeTransport, SyncTransport } from "@/domain/sync/webdav";
import {
  DATA_CHANGED_EVENT,
  SyncPhase,
  SyncStatus,
  autoBackupBeforeFirstSync,
  createBestSecretStore,
  createBestTransport,
  switchCurrentMember,
} from "@/domain/sync/controller";
import {
  ConnectDeps,
  MAX_ACTIVE_DEVICES,
  SECRET_FAMILY_KEY,
  SECRET_GDRIVE_REFRESH_TOKEN,
  SECRET_GDRIVE_ROOT_FOLDER_ID,
  SECRET_WEBDAV_CREDS,
  buildConnectionCode,
  connectNewFamily,
  credsBase64,
  disconnectSync,
  enqueueAllForSync,
  initialJoinMemberChoice,
  joinNameHint,
  joinFamily,
  parseConnectionCode,
  resetLocalSyncState,
} from "@/domain/sync/service";
import { getActiveSyncController } from "@/domain/sync/controller";
import { deleteMember, listDevices, listMembers, revokeDevice, saveDevice, saveMember } from "@/db/repo";
import { loadLocalSettings } from "@/db/db";
import QRCode from "qrcode";
import jsQR from "jsqr";

const MEMBER_COLORS = ["#0EA5E9", "#10B981", "#F59E0B", "#8B5CF6", "#EF4444", "#14B8A6", "#EC4899", "#6366F1"];

function getDb(): IDBDatabase {
  const db = (globalThis as { __kaznacheiDb?: IDBDatabase }).__kaznacheiDb;
  if (!db) throw new Error("БД не открыта");
  return db;
}

function relativeTime(iso: string | null): string {
  if (!iso) return "ещё не было";
  const diffMs = Date.now() - Date.parse(iso);
  if (diffMs < 60_000) return "только что";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} мин назад`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} ч назад`;
  return new Date(iso).toLocaleString("ru-RU");
}

// ---------------------------------------------------------------------------
// Статус (T2.6): контекст из App + индикатор
// ---------------------------------------------------------------------------

export const SyncStatusContext = createContext<{ status: SyncStatus | null }>({ status: null });

export function useSyncStatus(): SyncStatus | null {
  return useContext(SyncStatusContext).status;
}

const PHASE_TEXT: Record<SyncPhase, string> = {
  off: "Синхронизация выключена",
  offline: "Офлайн — данные в очереди",
  idle: "Синхронизация подключена",
  syncing: "Синхронизация…",
  ok: "Синхронизировано",
  error: "Ошибка синхронизации",
  revoked: "Устройство отключено из семьи",
};

const PHASE_DOT: Record<SyncPhase, string> = {
  off: "bg-gray-400",
  offline: "bg-gray-400",
  idle: "bg-emerald-500",
  syncing: "bg-yellow-500 animate-pulse",
  ok: "bg-emerald-500",
  error: "bg-red-500",
  revoked: "bg-red-500",
};

/** Короткий текст статуса для индикатора: «Синхронизировано 2 мин назад». */
function phaseShortText(status: SyncStatus): string {
  switch (status.phase) {
    case "ok":
      return `Синхронизировано ${relativeTime(status.lastSyncAt)}`;
    case "idle":
      return status.lastSyncAt ? `Синхронизировано ${relativeTime(status.lastSyncAt)}` : PHASE_TEXT.idle;
    case "offline":
      return status.queue > 0 ? `Офлайн · в очереди: ${status.queue}` : PHASE_TEXT.offline;
    case "error":
      return PHASE_TEXT.error;
    case "syncing":
      return PHASE_TEXT.syncing;
    case "revoked":
      return PHASE_TEXT.revoked;
    default:
      return PHASE_TEXT.off;
  }
}

/**
 * v1.6.1: предупреждение о дрейфе часов по HTTP Date сервера WebDAV
 * (положительный driftMs — часы ЭТОГО устройства отстают). Считается в
 * runSync по заголовку Date последнего ответа, а не по createdAt офлайн-батчей.
 */
export function driftWarning(outcome: { driftMs?: number | null } | SyncStatus | null): string {
  const drift = outcome ? (outcome as { driftMs?: number | null }).driftMs ?? null : null;
  if (drift == null) return "";
  const mins = Math.round(Math.abs(drift) / 60_000);
  const dir = drift > 0 ? "отстают" : "спешат";
  return `⚠️ Часы этого устройства ${dir} от остальных примерно на ${mins} мин — поправьте время, иначе изменения могут перезаписываться.`;
}

/** Индикатор в шапке (T2.6 п.1): тап — подсказка/ошибка/«Повторить». */
export function SyncIndicator(): ReactNode {
  const status = useSyncStatus();
  if (!status || status.phase === "off") return null;
  const text = phaseShortText(status);
  const retry =
    status.phase === "error" && getActiveSyncController() !== null ? (
      <button
        onClick={() =>
          void (async () => {
            await getActiveSyncController()?.syncNow();
            toast("Повтор синхронизации запущен", "success");
          })()
        }
        className="ml-1 shrink-0 rounded px-0.5 text-[11px] underline"
      >
        Повторить
      </button>
    ) : null;
  // v1.7.0 (хвост ревью v1.6.1): в driftWarning передаётся status.outcome,
  // а не весь status — иначе driftMs «прячется» и предупреждение о дрейфе
  // часов в попапе индикатора никогда не показывается.
  const drift = driftWarning(status.outcome);
  return (
    // v1.7.2 (живое тестирование): на 360px «Повторить» обрезалась справа —
    // цепочка обязана сжиматься: у обёртки min-w-0, у плашки min-w-0 +
    // truncate у текста, у точки и «Повторить» shrink-0 (не теряют форму).
    <span className="flex min-w-0 max-w-full items-center gap-1">
      <button
        onClick={() =>
          void confirmRequest({
            title: "Синхронизация",
            message: `${text}${status.error ? `\n\nПричина: ${status.error}` : ""}${drift ? `\n\n${drift}` : ""}`,
          })
        }
        className="flex min-w-0 items-center gap-1.5 rounded-full bg-surface-2 px-2 py-1 text-[11px] text-muted"
      >
        <span className={`h-2 w-2 shrink-0 rounded-full ${PHASE_DOT[status.phase]}`} />
        <span className="min-w-0 max-w-[120px] truncate">{text}</span>
      </button>
      {retry}
    </span>
  );
}

// ---------------------------------------------------------------------------
// QR-сканер (камера getUserMedia + jsQR), вставка кода как основной путь
// ---------------------------------------------------------------------------

function QrScanner({ onResult, onError }: { onResult: (code: string) => void; onError: (msg: string) => void }): ReactNode {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    let stopped = false;
    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        const video = videoRef.current;
        // v2.1.0 (B15): после await компонент мог размонтироваться (закрыли
        // форму) — гасим дорожки камеры, иначе камера остаётся включённой
        // (cleanup к этому моменту уже отработал с stream = null).
        if (stopped || !video) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        video.srcObject = stream;
        await video.play();
        const canvas = document.createElement("canvas");
        const ctx2d = canvas.getContext("2d", { willReadFrequently: true });
        const tick = () => {
          if (stopped) return;
          if (video.readyState === video.HAVE_ENOUGH_DATA && ctx2d) {
            canvas.width = video.videoWidth;
            canvas.height = video.videoHeight;
            ctx2d.drawImage(video, 0, 0);
            const img = ctx2d.getImageData(0, 0, canvas.width, canvas.height);
            const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
            if (code?.data && code.data.startsWith("KAZ1.")) {
              stopped = true;
              onResult(code.data);
              return;
            }
          }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        onError("Камера недоступна. Разрешите доступ к камере или вставьте код текстом.");
      }
    })();
    return () => {
      stopped = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="overflow-hidden rounded-lg bg-black">
      <video ref={videoRef} className="h-56 w-full object-cover" playsInline muted />
      <p className="bg-black/80 py-1 text-center text-xs text-white">Наведите камеру на QR-код первого телефона</p>
    </div>
  );
}

/** QR-изображение кода подключения (data-URL, без CDN). */
function QrImage({ code }: { code: string }): ReactNode {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    void QRCode.toDataURL(code, { width: 320, margin: 2, errorCorrectionLevel: "M" }).then(setSrc).catch(() => setSrc(null));
  }, [code]);
  if (!src) return <p className="text-sm text-muted">Генерация QR…</p>;
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt="QR-код подключения" className="mx-auto rounded-lg bg-white p-2" width={280} height={280} />;
}

// ---------------------------------------------------------------------------
// v1.7.0: OAuth Google (Custom Tab + PKCE + loopback) — опрос из JS
// ---------------------------------------------------------------------------

interface GdriveAuthOk {
  state: "ok";
  refreshToken: string;
}
interface GdriveAuthFail {
  state: "error";
  error: string;
}
type GdriveAuthResult = GdriveAuthOk | GdriveAuthFail;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Опрос результата входа Google (нативный код не блокирует мост): до 300 с —
 * v2.1.0 (B15) согласовано с нативным WAIT_TIMEOUT_MS (5 минут; раньше JS
 * сдавался через 3 минуты, пока пользователь ещё вводил пароль в браузере),
 * шаг 1.5 с. Отмена — cancelGdriveAuthPoll(); «нет сети»/отмена нативной
 * стороны возвращаются как error.
 */
let gdriveAuthPollCancelled = false;

/** v2.1.0 (B15): отмена активного опроса входа Google (закрытие формы/ошибка). */
export function cancelGdriveAuthPoll(): void {
  gdriveAuthPollCancelled = true;
}

async function pollGdriveAuth(): Promise<GdriveAuthResult> {
  gdriveAuthPollCancelled = false;
  const bridge = getBridge() as unknown as { gdriveAuthPoll?(): string } | null;
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    if (gdriveAuthPollCancelled) {
      return { state: "error", error: "Вход в Google отменён" };
    }
    await sleep(1500);
    if (gdriveAuthPollCancelled) {
      return { state: "error", error: "Вход в Google отменён" };
    }
    if (!bridge || typeof bridge.gdriveAuthPoll !== "function") {
      return { state: "error", error: "Нативный мост недоступен — обновите приложение" };
    }
    try {
      const parsed = JSON.parse(bridge.gdriveAuthPoll()) as { state?: string; refreshToken?: string; error?: string };
      if (parsed.state === "ok" && parsed.refreshToken) return { state: "ok", refreshToken: parsed.refreshToken };
      if (parsed.state === "error") return { state: "error", error: parsed.error ?? "Вход не завершён" };
    } catch {
      // некорректный ответ моста — попробуем ещё раз на следующем тике
    }
  }
  return { state: "error", error: "Время ожидания входа в Google истекло" };
}

/** Гарантирует папку Kaznachei/<familyId> и возвращает её fileId (мост gdriveResolve). */
async function resolveRootViaBridge(familyId: string): Promise<string> {
  const bridge = getBridge();
  if (!bridge || typeof bridge.gdriveResolve !== "function") {
    throw new Error("Нативный мост v1.7.0 недоступен — обновите приложение");
  }
  const raw = bridge.gdriveResolve(`Kaznachei/${familyId}`);
  if (!raw) throw new Error("Мост gdriveResolve недоступен — обновите приложение");
  const parsed = JSON.parse(raw) as { status?: number; rootFolderId?: string; error?: string };
  if (parsed.status !== 200 || !parsed.rootFolderId) {
    throw new Error(parsed.error ?? "Не удалось создать папку Kaznachei на Google Диске");
  }
  return parsed.rootFolderId;
}

// ---------------------------------------------------------------------------
// Главная секция
// ---------------------------------------------------------------------------

type View = "loading" | "intro" | "create" | "create-gdrive" | "join" | "scan" | "member-select" | "home" | "qr" | "members";

export function SyncSection(): ReactNode {
  const [view, setView] = useState<View>("loading");
  const [members, setMembers] = useState<Member[]>([]);
  const [devices, setDevices] = useState<Device[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [currentMemberId, setCurrentMemberId] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [deviceLabelDraft, setDeviceLabelDraft] = useState("");

  // Форма создания
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const [familyLabel, setFamilyLabel] = useState("Наша семья");
  const [showTutorial, setShowTutorial] = useState(false);

  // Форма подключения
  const [code, setCode] = useState("");
  const [pendingCode, setPendingCode] = useState<string | null>(null);
  const [joinMemberId, setJoinMemberId] = useState<string>("__new__");
  const [newMemberName, setNewMemberName] = useState("");
  const [deviceLabel, setDeviceLabel] = useState("");

  // Экран QR / участники
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [editMember, setEditMember] = useState<Member | null>(null);
  // v2.0.0 (B0.1): подсказка на экране выбора профиля (дубли «Я») +
  // инлайн-редактирование «Мой профиль» на главном экране секции.
  const [joinHint, setJoinHint] = useState<string | null>(null);
  const [profileEditing, setProfileEditing] = useState(false);

  const status = useSyncStatus();

  const load = useCallback(async () => {
    const local = await loadLocalSettings(getDb());
    setDeviceId(local.deviceId);
    setCurrentMemberId(local.currentMemberId);
    setDeviceLabel((prev) => prev || "Телефон");
    const [ms, ds] = await Promise.all([listMembers(), listDevices()]);
    setMembers(ms);
    setDevices(ds);
    const enabled = local.sync?.enabled === true;
    setView((prev) => {
      if (prev === "member-select" || prev === "qr" || prev === "members" || prev === "create-gdrive") return prev;
      return enabled ? "home" : "intro";
    });
  }, []);

  useEffect(() => {
    void load().catch(() => setView("intro"));
  }, [load]);

  // QR скрывается при сворачивании приложения (T2.5 п.3).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onHide = () => {
      if (document.visibilityState === "hidden") setQrCode(null);
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  // v2.1.1: опрос входа Google отменяется при размонтировании секции —
  // цикл pollGdriveAuth не переживает уход со вкладки (переключение вкладок/
  // тем), раньше он крутился до 5 минут вхолостую и его результат-тост мог
  // появиться в другой секции.
  useEffect(() => {
    return () => cancelGdriveAuthPoll();
  }, []);

  async function refreshAll(): Promise<void> {
    await load();
    window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
  }

  /**
   * v2.0.0 (B0.1): «лёгкий push» после переименования устройства/участника:
   * синк только при наличии сети, ошибки молча (без спама тостами) —
   * outbox всё равно отправится при следующем плановом цикле.
   */
  async function lightPush(): Promise<void> {
    const controller = getActiveSyncController();
    if (!controller) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    try {
      await controller.syncNow();
    } catch {
      // офлайн/ошибка — не мешаем пользователю, outbox уйдёт позже
    }
  }

  /** Сохранение имени/цвета участника (инлайн, «Мой профиль» и «Участники»). */
  async function saveProfile(): Promise<void> {
    if (!editMember) return;
    try {
      await saveMember({
        id: editMember.id,
        // v2.1.0 (B15): имя без пробелов по краям.
        name: editMember.name.trim() || "Участник",
        color: editMember.color,
        avatarInitial: (editMember.name.trim()[0] ?? "?").toUpperCase(),
      });
      setEditMember(null);
      setProfileEditing(false);
      await load();
      toast("Профиль сохранён — лента пометит операции новым именем", "success");
      void lightPush();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось сохранить профиль", "error", 6000);
    }
  }

  /** Переименование ЛЮБОГО активного устройства семьи (B0.1). */
  async function saveDeviceLabel(id: string, label: string): Promise<void> {
    if (!label.trim()) return;
    try {
      await saveDevice({ id, label: label.trim() });
      setEditingDeviceId(null);
      await load();
      toast("Название устройства обновлено", "success");
      void lightPush();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось переименовать устройство", "error", 6000);
    }
  }

  /** Удаление лишнего профиля (дубль «Я») — мягкий tombstone (B0.1). */
  async function doDeleteMember(m: Member): Promise<void> {
    if (
      !(await confirmRequest({
        title: `Удалить профиль «${m.name}»?`,
        message: "Профиль исчезнет у всех устройств семьи. Операции сохранятся. Нельзя удалить свой текущий профиль, последнего участника или профиль с активным устройством.",
        danger: true,
      }))
    )
      return;
    try {
      await deleteMember(m.id);
      await load();
      toast("Профиль удалён", "success");
      void lightPush();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось удалить профиль", "error", 6000);
    }
  }

  // --- Создание семейной группы (первое устройство) — Яндекс.Диск (доп. вариант) ---
  async function doCreate(): Promise<void> {
    if (!login.trim() || !password.trim()) {
      toast("Введите логин Яндекса и пароль приложения", "error");
      return;
    }
    setBusy("Создаём семейную группу…");
    try {
      const db = getDb();
      const secrets = createBestSecretStore(db);
      // Креды ДО первого запроса: нативный мост читает их из защищённого хранилища.
      await secrets.set(SECRET_WEBDAV_CREDS, credsBase64(login.trim(), password));
      const transport = await createBestTransport(db, secrets);
      if (!transport) throw new Error("Нативный WebDAV-мост недоступен — обновите приложение до v1.6.0");
      const local = await loadLocalSettings(db);
      const deps: ConnectDeps = {
        db,
        transport,
        secrets,
        identity: { deviceId: local.deviceId, memberId: local.currentMemberId },
        webdavLogin: login.trim(),
        webdavPassword: password,
        label: familyLabel.trim() || "Наша семья",
        provider: "webdav",
      };
      await autoBackupBeforeFirstSync(db);
      const result = await connectNewFamily(deps);
      await refreshAll();
      // v1.7.0 (хвост): планировщик мог быть остановлен при предыдущем
      // disconnect/revoked — возобновляем при новом подключении.
      getActiveSyncController()?.resume();
      setQrCode(result.connectionCode);
      setView("qr");
      toast("Семейная группа создана! Покажите QR второму телефону", "success", 5000);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось подключить Диск", "error", 6000);
    } finally {
      setBusy(null);
    }
  }

  // --- v1.7.0: создание семьи на Google Диске (основной вариант) ---
  async function doCreateGdrive(): Promise<void> {
    const bridge = getBridge();
    if (!bridge || typeof bridge.gdriveAuthStart !== "function") {
      toast("Нужна новая версия приложения (v1.7.0) — обновите APK", "error", 6000);
      return;
    }
    setBusy("Открываем вход в Google…");
    let connected = false;
    try {
      const startRes = bridge.gdriveAuthStart();
      if (startRes !== "ok") throw new Error(startRes ?? "Не удалось запустить вход в Google");
      const auth = await pollGdriveAuth();
      if (auth.state !== "ok") throw new Error(auth.error);
      setBusy("Создаём семейную группу на Google Диске…");
      const db = getDb();
      const secrets = createBestSecretStore(db);
      // v1.7.1 (P0 ревью v1.7.0): секреты ДО connectNewFamily — нативный мост
      // читает refresh-токен при каждом gdriveRequest, а СТАРЫЙ rootFolderId
      // (от другой семьи / прошлого подключения) обязан быть удалён ДО вызова:
      // иначе gdriveResolve вернёт старую папку, и ensureDirs/батчи пойдут в неё.
      await secrets.set(SECRET_GDRIVE_REFRESH_TOKEN, auth.refreshToken);
      await secrets.delete(SECRET_GDRIVE_ROOT_FOLDER_ID);
      const transport = createGdriveBridgeTransport();
      if (!transport) throw new Error("Нативный Google-мост недоступен — обновите приложение до v1.7.0");
      const local = await loadLocalSettings(db);
      const deps: ConnectDeps = {
        db,
        transport,
        secrets,
        identity: { deviceId: local.deviceId, memberId: local.currentMemberId },
        provider: "gdrive",
        gdriveRefreshToken: auth.refreshToken,
        resolveRootFolder: resolveRootViaBridge,
        label: familyLabel.trim() || "Наша семья",
      };
      await autoBackupBeforeFirstSync(db);
      const result = await connectNewFamily(deps);
      connected = true;
      await refreshAll();
      getActiveSyncController()?.resume();
      setQrCode(result.connectionCode);
      setView("qr");
      toast("Семейная группа создана на Google Диске! Покажите QR второму телефону", "success", 5000);
    } catch (e) {
      if (!connected) {
        // Подключение не завершилось — подчищаем секреты Google (лучшее усилие):
        // полусохранённый refresh-токен/папка старой семьи не должны остаться.
        try {
          const cleanup = createBestSecretStore(getDb());
          await cleanup.delete(SECRET_GDRIVE_REFRESH_TOKEN);
          await cleanup.delete(SECRET_GDRIVE_ROOT_FOLDER_ID);
        } catch {
          // хранилище недоступно — не мешаем показу ошибки
        }
      }
      // v2.1.0 (B15): отменяем активный JS-опрос входа + нативное ожидание.
      cancelGdriveAuthPoll();
      const bridgeNow = getBridge();
      if (bridgeNow && typeof bridgeNow.gdriveAuthCancel === "function") bridgeNow.gdriveAuthCancel();
      toast(e instanceof Error ? e.message : "Не удалось подключить Google Диск", "error", 6000);
    } finally {
      setBusy(null);
    }
  }

  // --- Подключение по коду (второе устройство) ---
  async function doJoin(rawCode: string): Promise<void> {
    setBusy("Подключаемся к семье…");
    let gdriveSecretsWritten = false;
    try {
      const payload = parseConnectionCode(rawCode);
      const db = getDb();
      const secrets = createBestSecretStore(db);
      let transport: SyncTransport | null;
      let deps: ConnectDeps;
      const local = await loadLocalSettings(db);
      const identity = { deviceId: local.deviceId, memberId: local.currentMemberId };
      if (payload.provider === "gdrive") {
        // Секреты Google ДО транспорта: мост читает их из защищённого хранилища.
        await secrets.set(SECRET_GDRIVE_REFRESH_TOKEN, payload.refreshToken!);
        await secrets.set(SECRET_GDRIVE_ROOT_FOLDER_ID, payload.rootFolderId!);
        gdriveSecretsWritten = true;
        transport = createGdriveBridgeTransport();
        if (!transport) throw new Error("Нативный Google-мост недоступен — обновите приложение до v1.7.0");
        deps = {
          db,
          transport,
          secrets,
          identity,
          provider: "gdrive",
          label: payload.label,
        };
      } else {
        await secrets.set(SECRET_WEBDAV_CREDS, credsBase64(payload.webdavLogin!, payload.webdavPassword!));
        transport = await createBestTransport(db, secrets);
        if (!transport) throw new Error("Нативный WebDAV-мост недоступен — обновите приложение до v1.6.0");
        deps = {
          db,
          transport,
          secrets,
          identity,
          webdavLogin: payload.webdavLogin!,
          webdavPassword: payload.webdavPassword!,
          label: payload.label,
          provider: "webdav",
        };
      }
      await autoBackupBeforeFirstSync(db);
      await joinFamily(deps, rawCode);
      gdriveSecretsWritten = false; // подключение завершилось — секреты остаются
      // v1.7.0 (хвост ревью v1.6.1): планировщик мог быть остановлен при
      // disconnect/revoked — новое подключение возобновляет его (без перезапуска).
      getActiveSyncController()?.resume();
      setPendingCode(rawCode);
      const ms = await listMembers();
      setMembers(ms);
      // v2.0.0 (B0.1, живой тест v1.8.1): НЕ выбираем молча локального «Я» —
      // если в семье уже есть другие участники, предлагаем ввести своё имя
      // или явно выбрать существующий профиль.
      const localMember = ms.find((m) => m.id === local.currentMemberId) ?? null;
      const choice = initialJoinMemberChoice(ms, localMember);
      setJoinMemberId(choice.selectedId);
      setJoinHint(choice.hint);
      setNewMemberName("");
      setView("member-select");
    } catch (e) {
      if (gdriveSecretsWritten) {
        // v1.7.1: joinFamily упал (лимит устройств/сеть/неверный код) —
        // подчищаем записанные секреты Google, чтобы не осталось полусвязанного
        // состояния и следующий вход начался с чистого листа.
        try {
          const cleanup = createBestSecretStore(getDb());
          await cleanup.delete(SECRET_GDRIVE_REFRESH_TOKEN);
          await cleanup.delete(SECRET_GDRIVE_ROOT_FOLDER_ID);
        } catch {
          // хранилище недоступно — не мешаем показу ошибки
        }
      }
      toast(e instanceof Error ? e.message : "Не удалось подключиться", "error", 6000);
    } finally {
      setBusy(null);
    }
  }

  // --- Выбор участника после подключения (T2.5 п.2) ---
  async function confirmJoin(): Promise<void> {
    if (!pendingCode) return;
    // Лимит активных устройств (T2.5).
    const ds = await listDevices();
    const active = ds.filter((d) => !d.isRevoked);
    if (active.length > MAX_ACTIVE_DEVICES) {
      toast(`Активных устройств уже ${active.length} — лимит ${MAX_ACTIVE_DEVICES}. Отключите неиспользуемое устройство на первом телефоне.`, "error", 7000);
      return;
    }
    setBusy("Сохраняем профиль…");
    try {
      const db = getDb();
      const local = await loadLocalSettings(db);
      let memberId = joinMemberId;
      if (memberId === "__new__") {
        const member = await saveMember({
          name: newMemberName.trim() || "Участник",
          color: MEMBER_COLORS[members.length % MEMBER_COLORS.length],
          avatarInitial: (newMemberName.trim()[0] ?? "?").toUpperCase(),
        });
        memberId = member.id;
      }
      await switchCurrentMember(db, memberId, local.deviceId);
      await saveDevice({ id: local.deviceId, memberId, label: deviceLabel.trim() || "Телефон", platform: /Android/i.test(navigator.userAgent) ? "android" : "web" });
      const controller = getActiveSyncController();
      if (controller) await controller.syncNow();
      await refreshAll();
      setView("home");
      toast("Готово! Данные семьи загружены", "success");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось сохранить профиль", "error", 6000);
    } finally {
      setBusy(null);
    }
  }

  // --- QR на первом устройстве («Подключить устройство») ---
  async function showQr(): Promise<void> {
    try {
      const db = getDb();
      const secrets = createBestSecretStore(db);
      const familyKey = await secrets.get(SECRET_FAMILY_KEY);
      const local = await loadLocalSettings(db);
      if (!familyKey || !local.sync) {
        toast("Секреты подключения не найдены — переподключите синхронизацию", "error", 6000);
        return;
      }
      if (local.sync.provider === "gdrive") {
        // v1.7.0: QR для Google Диска — fileId папки семьи + refresh_token
        // (второе устройство работает с той же папкой без пароля Google).
        const refreshToken = await secrets.get(SECRET_GDRIVE_REFRESH_TOKEN);
        const rootFolderId = await secrets.get(SECRET_GDRIVE_ROOT_FOLDER_ID);
        if (!refreshToken || !rootFolderId) {
          toast("Секреты Google Диска не найдены — переподключите синхронизацию", "error", 6000);
          return;
        }
        const code = buildConnectionCode({
          v: 1,
          familyId: local.sync.familyId,
          familyKey,
          label: local.sync.label,
          provider: "gdrive",
          rootFolderId,
          refreshToken,
        });
        setQrCode(code);
        setView("qr");
        return;
      }
      const creds = await secrets.get(SECRET_WEBDAV_CREDS);
      if (!creds) {
        toast("Секреты подключения не найдены — переподключите синхронизацию", "error", 6000);
        return;
      }
      // v1.6.1 (баг v1.6.0): atob даёт latin1; пароль приложения — ASCII,
      // но логин может быть не-ASCII (UTF-8 в base64 по credsBase64),
      // поэтому декодируем как UTF-8.
      const decoded = decodeURIComponent(escape(atob(creds)));
      const idx = decoded.indexOf(":");
      const code = buildConnectionCode({
        v: 1,
        familyId: local.sync.familyId,
        familyKey,
        webdavLogin: local.sync.webdavLogin,
        webdavPassword: idx >= 0 ? decoded.slice(idx + 1) : "",
        label: local.sync.label,
      });
      setQrCode(code);
      setView("qr");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось собрать код", "error", 6000);
    }
  }

  async function doSyncNow(): Promise<void> {
    const controller = getActiveSyncController();
    if (!controller) return;
    setBusy("Синхронизируем…");
    try {
      const res = await controller.syncNow();
      if (res?.status === "error") toast(res.error ?? "Ошибка синхронизации", "error", 6000);
      else if (res?.status === "ok") toast(`Готово: отправлено ${res.pushed}, получено ${res.pulled}`, "success");
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function doFullResync(): Promise<void> {
    if (!(await confirmRequest({ title: "Полная пересинхронизация?", message: "Все локальные данные будут заново отправлены в семью и сверены. Ничего не удаляется." }))) return;
    setBusy("Полная пересинхронизация…");
    try {
      const db = getDb();
      // v1.6.1 (баг v1.6.0): Re-pull раньше не сбрасывал acked/snapshotN —
      // «полная пересинхронизация» не перекачивала ни один батч повторно.
      await resetLocalSyncState(db);
      const n = await enqueueAllForSync(db);
      const controller = getActiveSyncController();
      if (controller) await controller.syncNow();
      toast(`В очередь поставлено записей: ${n} — состояние синка сброшено`, "success");
      await load();
    } finally {
      setBusy(null);
    }
  }

  async function doRevoke(d: Device): Promise<void> {
    if (!(await confirmRequest({ title: `Отключить «${d.label}»?`, message: "Устройство перестанет получать новые данные и не будет блокировать очистку старых. Его данные на Диске останутся до пересинхронизации.", danger: true }))) return;
    await revokeDevice(d.id);
    await doSyncNow();
    toast("Устройство отключено", "success");
    await load();
  }

  /** v1.6.1: после отключения синка планировщик больше не запускается. */
  function schedulerStopHint(): void {
    // dispose() останавливает планировщик; контроллер остаётся для ручных
    // повторов из UI (все они увидят sync.enabled === false и выйдут).
    getActiveSyncController()?.dispose();
  }

  async function doDisconnect(): Promise<void> {
    if (!(await confirmRequest({
      title: "Отключить синхронизацию на этом устройстве?",
      message: "Данные останутся в приложении, но новые изменения не будут уходить в семью. Пароль приложения и ключ семьи будут стёрты.",
      danger: true,
    }))) return;
    await disconnectSync(getDb(), createBestSecretStore(getDb()));
    // v1.6.1 (баг v1.6.0): индикатор/статус контроллера сразу «off» —
    // раньше точка в шапке ещё «висела» зелёной до перезапуска приложения.
    getActiveSyncController()?.markOff();
    schedulerStopHint();
    setView("intro");
    await load();
    toast("Синхронизация отключена", "success");
  }

  const memberName = (id: string): string => members.find((m) => m.id === id)?.name ?? "—";
  const sectionCls = "rounded-2xl bg-surface p-4 shadow-sm"; // v1.6.1: bg-surface-1 не существует
  const inputCls =
    "w-full rounded-lg border border-line bg-surface-2 px-3 py-2 text-sm text-main placeholder:text-faint focus:border-emerald-600 focus:outline-none";
  const primaryBtn =
    "w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-50";

  if (view === "loading") return null;

  // -------------------------------------------------------------------------
  // Не подключено: интро / создание / подключение
  // -------------------------------------------------------------------------
  if (view === "intro") {
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">👨‍👩‍👧 Семья и синхронизация</h2>
        <p className="mb-3 text-xs text-muted">
          Один бюджет на всю семью: операции мужа и жены сходятся на всех телефонах автоматически. Данные передаются
          зашифрованными (ключ только у вас), через ваш облачный диск — без серверов и подписок.
        </p>
        <div className="space-y-2">
          <button onClick={() => setView("create-gdrive")} className={primaryBtn}>
            Подключить Google Диск (бесплатно)
          </button>
          <button onClick={() => setView("join")} className="w-full rounded-lg bg-surface-2 py-2.5 text-sm font-semibold text-main active:bg-surface-3">
            Подключиться по QR-коду
          </button>
          <button onClick={() => setView("create")} className="w-full rounded-lg py-1.5 text-xs text-muted underline">
            Другой вариант: Яндекс.Диск (нужен Яндекс 360)
          </button>
        </div>
        <p className="mt-3 text-[11px] text-faint">
          Google Диск — бесплатно: нужен только Google-аккаунт и ~1 минута (вход в браузере). Данные семьи лежат в
          папке «Казначей» на вашем Диске в зашифрованном виде.
        </p>
      </section>
    );
  }

  // --- v1.7.0: создание семьи на Google Диске (основной вариант) ---
  if (view === "create-gdrive") {
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🔑 Подключаем ваш Google Диск</h2>
        <p className="mb-3 text-xs text-muted">
          Шаг 1 из 1: войдите в Google в открывшемся окне браузера и разрешите доступ только к файлам «Казначея».
          Данные семьи будут храниться в папке Kaznachei на вашем Диске в зашифрованном виде — Google видит только
          шифротекст.
        </p>
        <div className="mb-3 space-y-1.5 rounded-lg bg-surface-2 p-3 text-xs text-muted">
          <p>• Доступ выдаётся только к файлам, созданным приложением (scope drive.file) — остальные файлы Диска видны не будут.</p>
          <p>• Вход — через Chrome Custom Tab с PKCE; refresh-токен хранится в защищённом хранилище телефона.</p>
          <p>• Отозвать доступ можно в любой момент: myaccount.google.com/permissions.</p>
        </div>
        <div className="space-y-2">
          <input className={inputCls} value={familyLabel} onChange={(e) => setFamilyLabel(e.target.value)} placeholder="Название семьи" />
          <button onClick={() => void doCreateGdrive()} disabled={busy !== null} className={primaryBtn}>
            {busy ?? "Подключить Google Диск"}
          </button>
          <button onClick={() => setView("intro")} className="w-full rounded-lg bg-surface-2 py-2 text-sm text-muted active:bg-surface-3">
            Назад
          </button>
        </div>
      </section>
    );
  }

  if (view === "create") {
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🔑 Подключаем ваш Яндекс.Диск</h2>
        <p className="mb-3 text-xs text-muted">
          Дополнительный вариант для владельцев Яндекс 360 или своего WebDAV-сервера: введите логин Яндекса и «пароль
          приложения». Данные семьи будут храниться на вашем Диске в зашифрованном виде — Яндекс видит только шифротекст.
        </p>
        <button onClick={() => setShowTutorial((s) => !s)} className="mb-3 w-full rounded-lg bg-surface-2 py-2 text-xs font-medium text-muted active:bg-surface-3">
          {showTutorial ? "Скрыть инструкцию" : "Как получить пароль приложения? (~1 минута)"}
        </button>
        {showTutorial && (
          <ol className="mb-3 space-y-1.5 rounded-lg bg-surface-2 p-3 text-xs text-muted">
            <li>1. Откройте <span className="font-semibold text-main">id.yandex.ru</span> → «Безопасность».</li>
            <li>2. Найдите «Пароли приложений» → «Создать новый пароль».</li>
            <li>3. Выберите тип <span className="font-semibold text-main">«Файлы»</span> (Диск).</li>
            <li>4. Придумайте название, например «Казначей», и нажмите «Создать».</li>
            <li>5. Скопируйте показанный пароль (24 символа) и введите ниже. Логин — ваш адрес Яндекса без @yandex.ru.</li>
          </ol>
        )}
        <div className="space-y-2">
          <input className={inputCls} value={login} onChange={(e) => setLogin(e.target.value)} placeholder="Логин Яндекса (например, ivanov)" autoCapitalize="none" />
          <input className={inputCls} value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Пароль приложения (24 символа)" type="password" autoCapitalize="none" />
          <input className={inputCls} value={familyLabel} onChange={(e) => setFamilyLabel(e.target.value)} placeholder="Название семьи" />
          <button onClick={() => void doCreate()} disabled={busy !== null} className={primaryBtn}>
            {busy ?? "Создать семейную группу на Яндекс.Диске"}
          </button>
          <button onClick={() => setView("intro")} className="w-full rounded-lg bg-surface-2 py-2 text-sm text-muted active:bg-surface-3">
            Назад
          </button>
        </div>
      </section>
    );
  }

  if (view === "join" || view === "scan") {
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">📲 Подключение к семье</h2>
        <p className="mb-3 text-xs text-muted">
          Возьмите первый телефон семьи: «Настройки → Семья и синхронизация → Подключить устройство» и отсканируйте QR
          или вставьте текстовый код.
        </p>
        {view === "scan" ? (
          <QrScanner onResult={(c) => { setCode(c); void doJoin(c); }} onError={(m) => { toast(m, "error", 6000); setView("join"); }} />
        ) : (
          <div className="space-y-2">
            <textarea
              className={`${inputCls} min-h-[72px]`}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Вставьте код подключения (KAZ1.…) или отсканируйте QR"
            />
            <button onClick={() => void doJoin(code)} disabled={busy !== null || !code.trim()} className={primaryBtn}>
              {busy ?? "Подключиться"}
            </button>
          </div>
        )}
        {view === "join" && (
          <button onClick={() => setView("scan")} className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-sm font-medium text-main active:bg-surface-3">
            📷 Отсканировать QR-код камерой
          </button>
        )}
        <button onClick={() => setView("intro")} className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-sm text-muted active:bg-surface-3">
          Назад
        </button>
      </section>
    );
  }

  if (view === "member-select") {
    // v2.0.0 (B0.1): живая подсказка пока имя пустое или дублируется с существующим.
    const hint = joinNameHint(members, joinMemberId, newMemberName) ?? joinHint;
    const confirmDisabled = busy !== null || (joinMemberId === "__new__" && !newMemberName.trim());
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">Кто будет пользоваться этим устройством?</h2>
        <p className="mb-3 text-xs text-muted">Выберите свой профиль из семьи или создайте новый — так операции будут помечаться вашими цветами.</p>
        {hint && (
          <p className="mb-3 rounded-lg bg-amber-500/10 p-2 text-[11px] text-amber-600">
            ⚠️ {hint}
          </p>
        )}
        <div className="space-y-2">
          {members.map((m) => (
            <button
              key={m.id}
              onClick={() => setJoinMemberId(m.id)}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left ${joinMemberId === m.id ? "bg-emerald-600/15 ring-1 ring-emerald-600" : "bg-surface-2"}`}
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-white" style={{ backgroundColor: m.color }}>
                {m.avatarInitial}
              </span>
              <span className="flex-1 text-sm text-main">{m.name}</span>
            </button>
          ))}
          <button
            onClick={() => setJoinMemberId("__new__")}
            className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left ${joinMemberId === "__new__" ? "bg-emerald-600/15 ring-1 ring-emerald-600" : "bg-surface-2"}`}
          >
            <span className="flex h-7 w-7 items-center justify-center rounded-full bg-gray-400 text-xs font-bold text-white">+</span>
            <span className="flex-1 text-sm text-main">Создать новый профиль</span>
          </button>
          {joinMemberId === "__new__" && (
            <input className={inputCls} value={newMemberName} onChange={(e) => setNewMemberName(e.target.value)} placeholder="Имя, например «Жена»" />
          )}
          <input className={inputCls} value={deviceLabel} onChange={(e) => setDeviceLabel(e.target.value)} placeholder="Название устройства, например «Телефон жены»" />
          <button onClick={() => void confirmJoin()} disabled={confirmDisabled} className={primaryBtn}>
            {busy ?? "Завершить подключение"}
          </button>
          {joinMemberId === "__new__" && !newMemberName.trim() && (
            <p className="text-center text-[11px] text-faint">Введите имя профиля, чтобы завершить подключение</p>
          )}
        </div>
      </section>
    );
  }

  // -------------------------------------------------------------------------
  // QR-код подключения (первое устройство) — скрыть при сворачивании
  // -------------------------------------------------------------------------
  if (view === "qr" && qrCode) {
    // v1.7.0: текст предупреждения зависит от провайдера (QR для Google Диска
    // несёт доступ к папке «Казначей», отозвать — в myaccount.google.com/permissions).
    let qrProvider: "webdav" | "gdrive" = "webdav";
    try {
      qrProvider = parseConnectionCode(qrCode).provider ?? "webdav";
    } catch {
      // не должен случиться (код строим сами)
    }
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">📲 Подключить второе устройство</h2>
        <p className="mb-2 text-xs text-muted">
          На втором телефоне: установить «Казначей» → «Настройки → Подключиться по QR-коду». На ПК — отсканируйте код
          или вставьте текст.
        </p>
        <div className="mb-2 rounded-lg bg-amber-500/10 p-3 text-[11px] text-amber-600">
          {qrProvider === "gdrive" ? (
            <>⚠️ Код содержит доступ к папке «Казначей» на вашем Google Диске (только к ней). Показывайте его только
            членам семьи при личной встрече — не пересылайте в открытых чатах. Отозвать доступ можно в
            myaccount.google.com/permissions. Код скрывается, если свернуть приложение.</>
          ) : (
            <>⚠️ Код содержит доступ к вашему Диску. Показывайте его только членам семьи при личной встрече — не
            пересылайте в открытых чатах. Код скрывается, если свернуть приложение.</>
          )}
        </div>
        <QrImage code={qrCode} />
        <textarea className={`${inputCls} mt-2 min-h-[64px] text-[11px]`} value={qrCode} readOnly onFocus={(e) => e.target.select()} />
        <button
          onClick={() => {
            void navigator.clipboard?.writeText(qrCode).then(() => toast("Код скопирован — вставьте в защищённый чат семьи", "success"));
          }}
          className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-sm font-medium text-main active:bg-surface-3"
        >
          Скопировать код
        </button>
        <button onClick={() => setView("home")} className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-sm text-muted active:bg-surface-3">
          Скрыть код
        </button>
      </section>
    );
  }

  // -------------------------------------------------------------------------
  // Подключено: статус (T2.6), устройства, участники
  // -------------------------------------------------------------------------
  if (view === "members") {
    // v2.0.0 (B0.1): подсказка о дублирующихся именах (два «Я» — плохо).
    const duplicateHint = joinNameHint(members, currentMemberId, "");
    return (
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">👨‍👩‍👧 Участники семьи</h2>
        <p className="mb-3 text-xs text-muted">Профиль помечает ваши операции цветным бейджем в общей ленте.</p>
        {duplicateHint && (
          <p className="mb-3 rounded-lg bg-amber-500/10 p-2 text-[11px] text-amber-600">⚠️ {duplicateHint}</p>
        )}
        <div className="space-y-2">
          {members.map((m) => (
            <div key={m.id} className="flex items-center gap-3 rounded-lg bg-surface-2 px-3 py-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-white" style={{ backgroundColor: m.color }}>
                {m.avatarInitial}
              </span>
              <span className="flex-1 text-sm text-main">
                {m.name}
                {m.id === currentMemberId && <span className="text-xs text-faint"> · это я</span>}
              </span>
              {m.id !== currentMemberId && (
                <button
                  onClick={() =>
                    void (async () => {
                      // v2.1.0 (B15): try/catch + lightPush — смена профиля
                      // уходит на другие устройства сразу (Device в outbox).
                      try {
                        await switchCurrentMember(getDb(), m.id, deviceId);
                        await load();
                        toast(`Теперь это устройство ведёт ${m.name}`, "success");
                        void lightPush();
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось сменить профиль", "error", 6000);
                      }
                    })()
                  }
                  className="rounded-lg bg-surface-3 px-2 py-1 text-[11px] font-medium text-main active:opacity-80"
                >
                  Это я
                </button>
              )}
              {/* v2.0.0 (B0.1): удаление лишнего профиля (дубль «Я») — tombstone.
                  Свой текущий профиль не удаляется (кнопка скрыта); остальные
                  проверки (последний участник / активное устройство) — в deleteMember. */}
              {m.id !== currentMemberId && (
                <button onClick={() => void doDeleteMember(m)} className="p-1 text-faint active:text-red-500" title="Удалить профиль">
                  🗑
                </button>
              )}
              <button onClick={() => setEditMember({ ...m })} className="p-1 text-faint active:text-muted" title="Изменить">
                ✏️
              </button>
            </div>
          ))}
          {editMember && (
            <div className="space-y-2 rounded-lg bg-surface-2 p-3">
              <input
                className={inputCls}
                value={editMember.name}
                onChange={(e) => setEditMember({ ...editMember, name: e.target.value, avatarInitial: (e.target.value[0] ?? "?").toUpperCase() })}
                placeholder="Имя"
              />
              <div className="flex gap-2">
                {MEMBER_COLORS.map((c) => (
                  <button
                    key={c}
                    onClick={() => setEditMember({ ...editMember, color: c })}
                    className={`h-7 w-7 rounded-full ${editMember.color === c ? "ring-2 ring-main ring-offset-1" : ""}`}
                    style={{ backgroundColor: c }}
                  />
                ))}
              </div>
              <button
                onClick={() =>
                  void (async () => {
                    // v2.1.0 (B15): trim имени, try/catch и lightPush — как в
                    // saveProfile (инлайн «Мой профиль»).
                    try {
                      await saveMember({
                        ...editMember,
                        name: editMember.name.trim() || "Участник",
                      });
                      setEditMember(null);
                      await load();
                      toast("Профиль сохранён", "success");
                      void lightPush();
                    } catch (e) {
                      toast(e instanceof Error ? e.message : "Не удалось сохранить профиль", "error", 6000);
                    }
                  })()
                }
                className={primaryBtn}
              >
                Сохранить
              </button>
            </div>
          )}
          <button onClick={() => setView("home")} className="w-full rounded-lg bg-surface-2 py-2 text-sm text-muted active:bg-surface-3">
            Назад
          </button>
        </div>
      </section>
    );
  }

  // view === "home"
  const phase = status?.phase ?? "idle";
  // v2.0.0 (B0.1): свой профиль и своё устройство — раздельные блоки, чтобы
  // имя участника не путали с названием телефона.
  const myMember = members.find((m) => m.id === currentMemberId) ?? null;
  const myDevice = devices.find((d) => d.id === deviceId) ?? null;
  return (
    <section className={sectionCls}>
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-semibold text-main">👨‍👩‍👧 Семья и синхронизация</h2>
        <span className={`h-3 w-3 rounded-full ${PHASE_DOT[phase]}`} title={phaseShortText(status ?? ({} as SyncStatus))} />
      </div>

      <p className="mb-1 text-sm text-main">{phaseShortText(status ?? ({ phase: "idle", queue: 0, lastSyncAt: null, outcome: null } as SyncStatus))}</p>
      {status?.error && <p className="mb-2 text-xs text-red-500">{status.error}</p>}
      {status?.outcome?.driftMs != null && (
        <p className="mb-2 rounded-lg bg-amber-500/10 p-2 text-xs text-amber-600">
          {driftWarning(status.outcome)}
        </p>
      )}
      {status && status.queue > 0 && <p className="mb-2 text-xs text-muted">В очереди: {status.queue}</p>}

      <div className="mb-3 space-y-2">
        <button onClick={() => void doSyncNow()} disabled={busy !== null} className={primaryBtn}>
          {busy ?? "Синхронизировать сейчас"}
        </button>
        <div className="grid grid-cols-2 gap-2">
          <button onClick={() => void showQr()} className="rounded-lg bg-surface-2 py-2 text-sm font-medium text-main active:bg-surface-3">
            📲 Подключить устройство
          </button>
          <button onClick={() => setView("members")} className="rounded-lg bg-surface-2 py-2 text-sm font-medium text-main active:bg-surface-3">
            👤 Участники
          </button>
        </div>
        <button onClick={() => void doFullResync()} className="w-full rounded-lg bg-surface-2 py-2 text-xs text-muted active:bg-surface-3">
          Полная пересинхронизация (Re-pull)
        </button>
      </div>

      {/* v2.0.0 (B0.1): «Мой профиль» — имя/цвет участника (не название телефона).
          ✏️ меняет имя и букву/цвет текущего Member без захода в подэкран. */}
      <div className="mb-2 rounded-lg bg-surface-2 p-3">
        <div className="flex items-center justify-between">
          <p className="text-xs font-semibold text-muted">Мой профиль</p>
          {myMember && !profileEditing && (
            <button
              onClick={() => {
                setEditMember({ ...myMember });
                setProfileEditing(true);
              }}
              className="p-1 text-faint active:text-muted"
              title="Изменить имя и цвет"
            >
              ✏️
            </button>
          )}
        </div>
        {profileEditing && editMember ? (
          <div className="mt-2 space-y-2">
            <input
              className={inputCls}
              value={editMember.name}
              onChange={(e) => setEditMember({ ...editMember, name: e.target.value, avatarInitial: (e.target.value.trim()[0] ?? "?").toUpperCase() })}
              placeholder="Имя участника"
            />
            <div className="flex flex-wrap gap-2">
              {MEMBER_COLORS.map((c) => (
                <button
                  key={c}
                  onClick={() => setEditMember({ ...editMember, color: c })}
                  className={`h-7 w-7 rounded-full ${editMember.color === c ? "ring-2 ring-main ring-offset-1" : ""}`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
            <div className="flex gap-2">
              <button onClick={() => void saveProfile()} className={primaryBtn}>
                Сохранить профиль
              </button>
              <button
                onClick={() => {
                  setProfileEditing(false);
                  setEditMember(null);
                }}
                className="rounded-lg bg-surface-3 px-3 py-2 text-sm font-medium text-muted active:opacity-80"
              >
                Отмена
              </button>
            </div>
          </div>
        ) : (
          <div className="mt-1 flex items-center gap-2">
            {myMember && (
              <>
                <span className="flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-white" style={{ backgroundColor: myMember.color }}>
                  {myMember.avatarInitial}
                </span>
                <span className="flex-1 text-sm text-main">{myMember.name}</span>
              </>
            )}
          </div>
        )}
        <p className="mt-1 text-[10px] text-faint">Имя помечает операции бейджем в ленте — это не название телефона.</p>
      </div>

      {/* v2.0.0 (B0.1): «Это устройство» — название телефона (Device.label). */}
      {myDevice && (
        <div className="mb-2 rounded-lg bg-surface-2 p-3">
          <div className="flex items-center justify-between">
            <p className="text-xs font-semibold text-muted">Это устройство</p>
            {editingDeviceId !== myDevice.id && (
              <button
                onClick={() => {
                  setEditingDeviceId(myDevice.id);
                  setDeviceLabelDraft(myDevice.label);
                }}
                className="p-1 text-faint active:text-muted"
                title="Переименовать устройство"
              >
                ✏️
              </button>
            )}
          </div>
          {editingDeviceId === myDevice.id ? (
            <div className="mt-2 flex items-center gap-2">
              <input
                className="min-w-0 flex-1 rounded-lg border border-line bg-surface-3 px-2 py-1 text-sm text-main"
                value={deviceLabelDraft}
                onChange={(e) => setDeviceLabelDraft(e.target.value)}
                placeholder="Название телефона"
              />
              <button onClick={() => void saveDeviceLabel(myDevice.id, deviceLabelDraft)} className="shrink-0 rounded-lg bg-emerald-600 px-2 py-1 text-xs font-semibold text-white">
                ОК
              </button>
              <button onClick={() => setEditingDeviceId(null)} className="shrink-0 rounded-lg bg-surface-3 px-2 py-1 text-xs font-medium text-muted">
                Отмена
              </button>
            </div>
          ) : (
            <p className="mt-1 text-sm text-main">
              {myDevice.platform === "android" ? "📱" : "💻"} {myDevice.label}
            </p>
          )}
          <p className="mt-1 text-[10px] text-faint">Название телефона видно остальным в списке устройств семьи.</p>
        </div>
      )}

      {/* Устройства семьи (T2.6 п.2) */}
      <p className="mb-1 text-xs font-semibold text-muted">Устройства семьи ({devices.filter((d) => !d.isRevoked).length}/{MAX_ACTIVE_DEVICES})</p>
      <div className="space-y-2">
        {devices.map((d) => (
          <div key={d.id} className={`space-y-2 rounded-lg bg-surface-2 px-3 py-2 ${d.isRevoked ? "opacity-50" : ""}`}>
            {/* v1.6.1: строка устройства без сжатия; форма переименования —
                ОТДЕЛЬНОЙ строкой ниже (flex-wrap не спасал на 360px). */}
            <div className="flex items-center gap-3">
              <span className="text-lg">{d.platform === "android" ? "📱" : "💻"}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-main">
                  {d.label}
                  {d.id === deviceId && <span className="text-xs text-faint"> · это устройство</span>}
                </p>
                <p className="text-[11px] text-muted">
                  {memberName(d.memberId)} · был(а) {relativeTime(d.lastSeenAt)}
                  {d.isRevoked ? " · отключено" : ""}
                </p>
              </div>
              {!d.isRevoked && editingDeviceId !== d.id && (
                <button
                  onClick={() => {
                    setEditingDeviceId(d.id);
                    setDeviceLabelDraft(d.label);
                  }}
                  className="p-1 text-faint active:text-muted"
                  title="Переименовать"
                >
                  ✏️
                </button>
              )}
              {!d.isRevoked && (
                <button onClick={() => void doRevoke(d)} className="p-1 text-faint active:text-red-500" title="Отключить устройство">
                  🚫
                </button>
              )}
            </div>
            {editingDeviceId === d.id && !d.isRevoked && (
              <div className="flex items-center gap-2">
                <input
                  className="min-w-0 flex-1 rounded-lg border border-line bg-surface-3 px-2 py-1 text-sm text-main"
                  value={deviceLabelDraft}
                  onChange={(e) => setDeviceLabelDraft(e.target.value)}
                  placeholder="Название устройства"
                />
                <button
                  onClick={() => void saveDeviceLabel(d.id, deviceLabelDraft)}
                  className="shrink-0 rounded-lg bg-emerald-600 px-2 py-1 text-xs font-semibold text-white"
                >
                  ОК
                </button>
                <button
                  onClick={() => setEditingDeviceId(null)}
                  className="shrink-0 rounded-lg bg-surface-3 px-2 py-1 text-xs font-medium text-muted"
                >
                  Отмена
                </button>
              </div>
            )}
          </div>
        ))}
      </div>

      <button onClick={() => void doDisconnect()} className="mt-3 w-full rounded-lg bg-surface-2 py-2 text-xs text-red-500 active:bg-surface-3">
        Отключить синхронизацию на этом устройстве
      </button>
    </section>
  );
}
