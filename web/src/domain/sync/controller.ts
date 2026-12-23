/**
 * Контроллер синхронизации Этапа 2 (T2.3/T2.6): сборка транспорт+секреты из
 * окружения, статус для индикатора, триггеры (старт, online,
 * visibilitychange, изменение данных через событие kaznachei-data-changed
 * из db.ts, ручной запуск) и планировщик с backoff (scheduler.ts).
 *
 * Единая точка правды о «подключено ли»: LocalDeviceSettings.sync.enabled.
 */

import { STORE, getOne, outboxEntries, putOne, putWithOutbox, loadLocalSettings } from "@/db/db";
import { LocalDeviceSettings, SyncOutcome } from "@/db/schema";
import { getBridge } from "@/domain/bridge";
import { buildBackupJson } from "@/domain/backup";
import { localTodayIso } from "@/domain/format";
import { saveOrDownload } from "@/domain/bridge";
import { SyncScheduler } from "./scheduler";
import {
  SECRET_WEBDAV_CREDS,
  SecretStore,
  SyncRunResult,
  createLocalSecretStore,
  runSync,
} from "./service";
import { createBridgeTransport, createFetchTransport, createGdriveBridgeTransport, SyncTransport } from "./webdav";

export const DATA_CHANGED_EVENT = "kaznachei-data-changed";

/** Секреты на Android — EncryptedSharedPreferences (мост), в браузере — IndexedDB. */
export function createBestSecretStore(db: IDBDatabase): SecretStore {
  const bridge = getBridge();
  if (
    bridge &&
    typeof bridge.secureGet === "function" &&
    typeof bridge.securePut === "function" &&
    typeof bridge.secureDelete === "function"
  ) {
    return {
      async get(key) {
        return bridge.secureGet!(key);
      },
      async set(key, value) {
        const res = bridge.securePut!(key, value);
        if (res !== "ok") throw new Error(res ?? "Не удалось сохранить секрет");
      },
      async delete(key) {
        const res = bridge.secureDelete!(key);
        if (res !== "ok") throw new Error(res ?? "Не удалось удалить секрет");
      },
    };
  }
  return createLocalSecretStore(db);
}

/** Нативный мост-транспорт (по провайдеру), либо fetch-транспорт по кредам, либо null. */
export async function createBestTransport(db: IDBDatabase, secrets: SecretStore): Promise<SyncTransport | null> {
  const local = await loadLocalSettings(db);
  // v1.7.0: Google Диск — свой мост (refresh_token в EncryptedSharedPreferences).
  if (local.sync?.provider === "gdrive") return createGdriveBridgeTransport();
  const bridgeTransport = createBridgeTransport();
  if (bridgeTransport) return bridgeTransport;
  const creds = await secrets.get(SECRET_WEBDAV_CREDS);
  if (!creds) return null;
  return createFetchTransport(creds);
}

/** Подключён ли синк на этом устройстве. */
export async function isSyncEnabled(db: IDBDatabase): Promise<boolean> {
  const local = await loadLocalSettings(db);
  return local.sync?.enabled === true;
}

export type SyncPhase = "off" | "offline" | "idle" | "syncing" | "ok" | "error" | "revoked";

export interface SyncStatus {
  phase: SyncPhase;
  /** Несколько элементов в очереди (outbox) — «В очереди: N». */
  queue: number;
  lastSyncAt: string | null;
  outcome: SyncOutcome | null;
  /** Причина ошибки последней попытки (для тапа по красной точке). */
  error?: string;
}

function statusFrom(
  local: LocalDeviceSettings,
  phase: SyncPhase,
  queue: number,
  error?: string,
): SyncStatus {
  return {
    phase,
    queue,
    lastSyncAt: local.sync?.lastSyncAt ?? null,
    outcome: local.sync?.lastOutcome ?? null,
    error: error ?? (local.sync?.lastOutcome?.ok === false ? local.sync.lastOutcome.error : undefined),
  };
}

export interface SyncController {
  /** Старт приложения: первичный синк + подписка на триггеры. */
  start(): void;
  /** Немедленный цикл (кнопка «Синхронизировать сейчас» / pull-to-refresh). */
  syncNow(): Promise<SyncRunResult | null>;
  /** Данные изменились: debounce 3 c → цикл (T2.3 триггер 3). */
  notifyChange(): void;
  /** Текущий статус для индикатора. */
  status(): Promise<SyncStatus>;
  /** Остановка (отключение синка). */
  dispose(): void;
  /** v1.6.1: сразу погасить индикатор в «off» (после disconnectSync). */
  markOff(): void;
  /**
   * v1.7.0 (хвост ревью v1.6.1): возобновление планировщика после stop() —
   * при новом подключении (create/join) без перезапуска приложения.
   */
  resume(): void;
}

/**
 * Автобэкап перед ПЕРВЫМ синком (T2.3 п.6): JSON-файл в Downloads
 * (Android) или браузерная загрузка (ПК). Тихий — без диалогов.
 */
export async function autoBackupBeforeFirstSync(db: IDBDatabase): Promise<void> {
  const local = await loadLocalSettings(db);
  if (local.sync?.lastSyncAt) return; // первый синк уже был
  const json = await buildBackupJson(db);
  // v1.6.1: локальная дата в имени файла (UTC-срез в полночь по Москве
  // давал «завтрашнюю» дату файла).
  saveOrDownload(`kaznachei-backup-${localTodayIso()}.json`, json, "application/json");
}

export function createSyncController(
  db: IDBDatabase,
  onStatus: (status: SyncStatus) => void,
): SyncController {
  const scheduler = new SyncScheduler({
    run: async () => {
      const local = await loadLocalSettings(db);
      if (local.sync?.enabled !== true) {
        return { status: "ok" };
      }
      const secrets = createBestSecretStore(db);
      const transport = await createBestTransport(db, secrets);
      if (!transport) {
        return { status: "error", error: "Нет транспорта — обновите приложение до v1.7.0" };
      }
      const result = await runSync({
        db,
        transport,
        secrets,
        identity: { deviceId: local.deviceId, memberId: local.currentMemberId },
        config: {
          familyId: local.sync.familyId,
          webdavLogin: local.sync.webdavLogin,
          label: local.sync.label,
          provider: local.sync.provider ?? "webdav",
        },
      });
      if (result.status !== "error") {
        // lastSeenAt обновляется внутри runSync (Device); локальный статус тоже.
        // v1.7.0: причина revoked (отзыв устройства / отозванный Google-доступ)
        // доносится в статус — тап по индикатору показывает понятный текст.
        const fresh = await loadLocalSettings(db);
        emit(statusFrom(fresh, result.status === "revoked" ? "revoked" : "ok", await queueCount(), result.error));
        // v1.6.1 (баг v1.6.0): при revoked планировщик останавливается НАВСЕГДА —
        // раньше за stop() следовал resume(), и отозванное устройство продолжало
        // долбить Диск по backoff-расписанию. Возобновление — только через
        // controller.resume() при НОВОМ подключении (v1.7.0).
        // v2.1.0 (A4): stop() — ТОЛЬКО при revoked. Раньше stop() вызывался на
        // каждый успешный/отозванный результат и «съедал» changeTimer:
        // накопленный за время синка отложенный push терялся, и изменения
        // выгружались только при следующем внешнем триггере.
        if (result.status === "revoked") {
          scheduler.stop();
        }
      } else {
        const fresh = await loadLocalSettings(db);
        emit(statusFrom(fresh, "error", await queueCount(), result.error));
      }
      return result;
    },
  });

  const emit = (s: SyncStatus) => onStatus(s);

  /** v2.1.0 (A4): слушатели window, поставленные start() — снимаются в dispose(). */
  let windowListeners: Array<[string, EventListener]> | null = null;

  async function queueCount(): Promise<number> {
    try {
      return (await outboxEntries(db)).length;
    } catch {
      return 0;
    }
  }

  async function pushStatus(phase?: SyncPhase, error?: string): Promise<void> {
    const local = await loadLocalSettings(db);
    if (local.sync?.enabled !== true) {
      emit(statusFrom(local, "off", await queueCount()));
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      emit(statusFrom(local, "offline", await queueCount()));
      return;
    }
    if (phase) {
      emit(statusFrom(local, phase, await queueCount(), error));
      return;
    }
    emit(statusFrom(local, "idle", await queueCount()));
  }

  const controller: SyncController = {
    start() {
      void pushStatus();
      void scheduler.syncNow();
      if (typeof window !== "undefined") {
        // v2.1.0 (A4): ссылки на обработчики сохраняются — dispose() снимает ВСЕ
        // слушатели (раньше контроллер оставался жить после dispose).
        const onOnline = () => {
          scheduler.resetBackoff();
          void scheduler.syncNow();
        };
        const onOffline = () => {
          void pushStatus("offline");
        };
        const onVisibility = () => {
          if (document.visibilityState === "visible") {
            void scheduler.syncNow();
          }
        };
        const onDataChanged = () => {
          // v2.1.0 (A2): отложенный push — ТОЛЬКО на локальные мутации.
          // После pull db.ts тоже шлёт kaznachei-data-changed (для вкладок);
          // запускать от него sync нельзя — получается цикл
          // pull → событие → notifyChange → pull. Локальная мутация всегда
          // пишет sync_outbox, поэтому пустой outbox = событие от pull.
          void queueCount().then((n) => {
            if (n > 0) scheduler.notifyChange();
          });
        };
        window.addEventListener("online", onOnline);
        window.addEventListener("offline", onOffline);
        window.addEventListener("visibilitychange", onVisibility);
        window.addEventListener(DATA_CHANGED_EVENT, onDataChanged);
        windowListeners = [
          ["online", onOnline],
          ["offline", onOffline],
          ["visibilitychange", onVisibility],
          [DATA_CHANGED_EVENT, onDataChanged],
        ];
      }
    },
    async syncNow() {
      await pushStatus("syncing");
      const res = await scheduler.syncNow();
      if (res === null) await pushStatus();
      return res as SyncRunResult | null;
    },
    notifyChange() {
      scheduler.notifyChange();
    },
    async status() {
      const local = await loadLocalSettings(db);
      return statusFrom(local, local.sync?.enabled === true ? "idle" : "off", await queueCount());
    },
    dispose() {
      scheduler.stop();
      // v2.1.0 (A4): снимаем все 4 window-слушателя, поставленные start().
      if (windowListeners) {
        for (const [type, fn] of windowListeners) {
          try {
            window.removeEventListener(type, fn);
          } catch {
            // среда без DOM — слушателей не было
          }
        }
        windowListeners = null;
      }
    },
    markOff() {
      void (async () => {
        const local = await loadLocalSettings(db);
        emit({ phase: "off", queue: await queueCount(), lastSyncAt: local.sync?.lastSyncAt ?? null, outcome: null });
      })();
    },
    /** v1.7.0: новое подключение после disconnect/revoked — планировщик снова жив. */
    resume() {
      scheduler.resume();
      scheduler.resetBackoff();
      void pushStatus();
    },
  };

  return controller;
}

/**
 * Смена текущего участника (T2.4): LocalDeviceSettings.currentMemberId
 * синхронизируется с Device.memberId этого устройства; оба ставятся в outbox.
 *
 * v2.0.0 (B0.1, живой тест v1.8.1): Device раньше писался putOne БЕЗ
 * sync_outbox — смена владельца устройства не уходила на второй телефон,
 * там устройство навсегда оставалось привязанным к старому участнику (и
 * после переименования участника лента продолжала показывать старый бейдж).
 * Теперь Device пишется putWithOutbox — одна транзакция [devices, sync_outbox].
 */
export async function switchCurrentMember(db: IDBDatabase, memberId: string, deviceId: string): Promise<void> {
  const local = await loadLocalSettings(db);
  await putOne(db, STORE.localSettings, { ...local, currentMemberId: memberId });
  const device = await getOne<{ id: string; memberId: string }>(db, STORE.devices, deviceId);
  if (device) {
    const now = new Date().toISOString();
    const updated: { id: string; memberId: string; updatedAt: string } = { ...device, memberId, updatedAt: now };
    await putWithOutbox(db, STORE.devices, updated, device.id, now);
  }
  window.dispatchEvent(new Event(DATA_CHANGED_EVENT));
  window.dispatchEvent(new Event("kaznachei-member-changed"));
}

// ---------------------------------------------------------------------------
// Реестр активного контроллера: UI (sync.tsx, индикатор) обращается без пропсов
// ---------------------------------------------------------------------------

let activeController: SyncController | null = null;

export function setActiveSyncController(controller: SyncController | null): void {
  activeController = controller;
}

export function getActiveSyncController(): SyncController | null {
  return activeController;
}
