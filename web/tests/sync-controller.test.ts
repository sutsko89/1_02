/**
 * v2.1.1 регресс-тесты контроллера синка (хвосты A2/A4):
 *  - A2: событие kaznachei-data-changed при ПУСТОМ sync_outbox (после pull)
 *    НЕ запускает отложенный push — нет цикла «pull → событие → sync»;
 *    непустой outbox (локальная мутация) — запускает ровно один цикл;
 *  - A4: после УСПЕШНОГО цикла планировщик жив (changeTimer не теряется:
 *    scheduler.stop() — только при revoked), а dispose() останавливает
 *    планировщик и снимает все window-слушатели; revoked по-прежнему
 *    останавливает планировщик до resume().
 *
 * runSync замокан (vi.mock): транспорт не нужен — проверяется ТОЛЬКО логика
 * триггеров контроллера. fake-indexeddb выполняется на реальном setImmediate,
 * поэтому под фейковыми таймерами подменяются только setTimeout/clearTimeout,
 * а между шагами даются макротаск-раунды на завершение цепочек IndexedDB.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { CHANGE_DEBOUNCE_MS } from "@/domain/sync/scheduler";
import { STORE, putOne, putWithOutbox } from "@/db/db";
import { type LocalDeviceSettings } from "@/db/schema";

// Мок ТОЛЬКО runSync — остальные экспорты service остаются настоящими
// (контроллер импортирует SECRET_WEBDAV_CREDS и createLocalSecretStore).
vi.mock("@/domain/sync/service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/domain/sync/service")>();
  return { ...actual, runSync: vi.fn() };
});

import { runSync } from "@/domain/sync/service";
import { DATA_CHANGED_EVENT, createSyncController, type SyncStatus } from "@/domain/sync/controller";

const runSyncMock = vi.mocked(runSync);

const okResult = { status: "ok", pushed: 0, pulled: 0, compacted: 0, driftMs: null } as const;

async function freshDb(): Promise<IDBDatabase> {
  const name = `kaznachei-ctrl-${Math.random().toString(36).slice(2)}`;
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    const db = req.result;
    db.createObjectStore(STORE.localSettings, { keyPath: "deviceId" });
    db.createObjectStore(STORE.syncOutbox, { keyPath: "seq", autoIncrement: true });
    db.createObjectStore(STORE.categories, { keyPath: "id" });
  };
  await new Promise<void>((resolve, reject) => {
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  return req.result as IDBDatabase;
}

function localSettings(): LocalDeviceSettings {
  return {
    deviceId: "dev-ctrl-1",
    currentMemberId: "member-1",
    theme: "system",
    hideAmounts: false,
    hapticsEnabled: true,
    pinEnabled: false,
    biometricEnabled: false,
    autoLockSeconds: 0,
    lastUsedAccountByType: {},
    lastCursor: null,
    firedBudgetAlerts: [],
    reminderConfig: {
      recurringEnabled: false,
      recurringTime: "20:00",
      budgetAlertsEnabled: false,
      eveningEnabled: false,
      eveningTime: "21:00",
    },
    migratedV1: true,
    migrationSnapshotAt: null,
    sync: {
      enabled: true,
      familyId: "fam-1",
      webdavLogin: "login",
      label: "Семья",
      provider: "webdav",
      connectedAt: "2026-12-23T00:00:00.000Z",
      lastSyncAt: null,
      lastOutcome: null,
      acked: {},
      snapshotN: 0,
    },
    // Ключ секрета — литерал SECRET_WEBDAV_CREDS ("sync:webdav_creds"), как его
    // пишет connectNewFamily: creds есть → createBestTransport вернёт транспорт
    // (сам transport в тесте не используется — runSync замокан).
    syncSecrets: { "sync:webdav_creds": "bG9naW46cGFzcw==" } as unknown as LocalDeviceSettings["syncSecrets"],
  };
}

async function putOneLocal(db: IDBDatabase): Promise<void> {
  await putOne(db, STORE.localSettings, localSettings());
}

/** Продвинуть фейковые таймеры и дать fake-indexeddb выполнить цепочки промисов. */
async function tick(ms: number): Promise<void> {
  let remaining = ms;
  while (remaining > 0) {
    const step = Math.min(remaining, 250);
    await vi.advanceTimersByTimeAsync(step);
    remaining -= step;
  }
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
}

/** Ждать условия, продвигая таймеры и макротаски (у IndexedDB длинные цепочки). */
async function waitUntil(cond: () => boolean, maxMs = 10_000): Promise<void> {
  let waited = 0;
  while (!cond() && waited < maxMs) {
    await tick(100);
    waited += 100;
  }
}

describe("v2.1.1 контроллер синка (A2/A4)", () => {
  let fakeWindow: EventTarget;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    runSyncMock.mockReset();
    runSyncMock.mockResolvedValue(okResult);
    fakeWindow = new EventTarget();
    (globalThis as { window?: unknown }).window = fakeWindow;
    (globalThis as { document?: unknown }).document = { visibilityState: "visible" };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
  });

  it("A2: событие data-changed при пустом outbox НЕ зовёт notifyChange, при непустом — ровно один цикл", async () => {
    const db = await freshDb();
    await putOneLocal(db);
    const controller = createSyncController(db, () => undefined);
    controller.start();
    // Стартовый цикл (start → syncNow) — 1 запуск.
    await waitUntil(() => runSyncMock.mock.calls.length >= 1);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // Pull-стиль: событие data-changed при ПУСТОМ outbox → отложенного push нет.
    fakeWindow.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    await tick(CHANGE_DEBOUNCE_MS + 100);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // Локальная мутация: непустой outbox → ровно ОДИН отложенный push
    // (несколько событий подряд склеиваются debounce'ом).
    await putWithOutbox(db, STORE.categories, { id: "cat-1" }, "cat-1", "2026-12-23T00:00:00.000Z");
    fakeWindow.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    fakeWindow.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    await waitUntil(() => runSyncMock.mock.calls.length >= 2);
    // …и после полного окна debounce ТРЕТИЙ запуск не появляется.
    await tick(CHANGE_DEBOUNCE_MS + 100);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    controller.dispose();
  });

  it("A4: после успешного цикла changeTimer жив, после dispose() планировщик и слушатели остановлены", async () => {
    const db = await freshDb();
    await putOneLocal(db);
    const controller = createSyncController(db, () => undefined);
    controller.start();
    await waitUntil(() => runSyncMock.mock.calls.length >= 1);
    expect(runSyncMock).toHaveBeenCalledTimes(1);

    // Успешный цикл НЕ останавливает планировщик (раньше stop() «съедал»
    // changeTimer после каждого ok) — notifyChange работает дальше.
    controller.notifyChange();
    await waitUntil(() => runSyncMock.mock.calls.length >= 2);
    expect(runSyncMock).toHaveBeenCalledTimes(2);

    // dispose(): планировщик остановлен...
    controller.dispose();
    controller.notifyChange();
    await tick(CHANGE_DEBOUNCE_MS * 2);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
    // ...и window-слушатели сняты: событие с непустым outbox больше не циклит.
    await putWithOutbox(db, STORE.categories, { id: "cat-2" }, "cat-2", "2026-12-23T00:00:00.000Z");
    fakeWindow.dispatchEvent(new Event(DATA_CHANGED_EVENT));
    await tick(CHANGE_DEBOUNCE_MS + 100);
    expect(runSyncMock).toHaveBeenCalledTimes(2);
  });

  it("A4 (ревокация по-прежнему останавливает планировщик до resume)", async () => {
    const db = await freshDb();
    await putOneLocal(db);
    runSyncMock.mockResolvedValue({ status: "revoked", pushed: 0, pulled: 0, compacted: 0, driftMs: null });
    const controller = createSyncController(db, () => undefined);
    controller.start();
    await waitUntil(() => runSyncMock.mock.calls.length >= 1);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    // revoked → stop(): notifyChange больше не запускает цикл.
    controller.notifyChange();
    await tick(CHANGE_DEBOUNCE_MS + 100);
    expect(runSyncMock).toHaveBeenCalledTimes(1);
    controller.dispose();
  });
});
