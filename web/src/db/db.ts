/**
 * Слой IndexedDB v2 (T0.5). DB "kaznachei", version 3.
 *
 * Открытие:
 *  1. onupgradeneeded (v1/v2 → 3): снимок legacy-store в `_migration_backup_v1`,
 *     пересоздание `accounts/categories/transactions` под строковый keyPath "id",
 *     удаление legacy `recurring` и `settings`.
 *  2. После открытия — `ensureMigrated()`: идемпотентная трансформация снимка
 *     в v2-записи (повторный запуск безопасен: v2-store очищаются перед записью).
 */
import {
  Account,
  Budget,
  Category,
  FamilySettings,
  LocalDeviceSettings,
  Member,
  MigrationBackupEntry,
  RecurringRule,
  SyncOutboxItem,
  Template,
  Transaction,
} from "./schema";
import type { V1Dump } from "./v1";
import { V1_STORES } from "./v1";
import {
  MigrationContext,
  MigrationOutput,
  backfillCategoryVisuals,
  freshSeed,
  migrateV1Dump,
} from "./migrate";
import { uuid } from "./ids";
import { localTodayIso } from "@/domain/format";

export const DB_NAME = "kaznachei";
export const DB_VERSION = 3;

export const STORE = {
  members: "members",
  devices: "devices",
  familySettings: "family_settings",
  localSettings: "local_device_settings",
  accounts: "accounts",
  categories: "categories",
  tags: "tags",
  transactions: "transactions",
  recurringRules: "recurring_rules",
  budgets: "budgets",
  goals: "goals",
  debts: "debts",
  debtPayments: "debt_payments",
  exchangeRates: "exchange_rates",
  importBatches: "import_batches",
  syncOutbox: "sync_outbox",
  templates: "templates",
  migrationBackup: "_migration_backup_v1",
} as const;

export type StoreName = (typeof STORE)[keyof typeof STORE];

export const ALL_STORES: readonly StoreName[] = Object.values(STORE);

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function getAll<T = unknown>(db: IDBDatabase, store: StoreName): Promise<T[]> {
  return req(db.transaction(store, "readonly").objectStore(store).getAll()) as Promise<T[]>;
}

export async function getOne<T = unknown>(
  db: IDBDatabase,
  store: StoreName,
  key: IDBValidKey,
): Promise<T | undefined> {
  return req(db.transaction(store, "readonly").objectStore(store).get(key)) as Promise<T | undefined>;
}

export async function putMany(db: IDBDatabase, store: StoreName, items: unknown[]): Promise<void> {
  if (items.length === 0) return;
  const tx = db.transaction(store, "readwrite");
  const os = tx.objectStore(store);
  for (const item of items) os.put(item);
  await txDone(tx);
  notifyDataChanged();
}

export async function putOne(db: IDBDatabase, store: StoreName, item: unknown): Promise<void> {
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).put(item);
  await txDone(tx);
  notifyDataChanged();
}

/**
 * Этап 2 (T2.1): запись синхронизируемой сущности ОДНОВРЕМЕННО с записью в
 * sync_outbox — одна readwrite-транзакция на [store, sync_outbox]. Раньше
 * сущность записывалась отдельной транзакцией: сбой между put сущности и
 * put outbox терял изменение для синка (на других устройствах оно бы
 * «не существовало»). entityType = имя store.
 */
export async function putWithOutbox(
  db: IDBDatabase,
  store: StoreName,
  item: { id?: unknown },
  entityId: string,
  updatedAt: string,
): Promise<void> {
  const tx = db.transaction([store, STORE.syncOutbox], "readwrite");
  tx.objectStore(store).put(item);
  tx.objectStore(STORE.syncOutbox).put({ entityType: store, entityId, updatedAt });
  await txDone(tx);
  notifyDataChanged();
}

/** То же для массива записей одного store (одна транзакция на всё). */
export async function putManyWithOutbox(
  db: IDBDatabase,
  store: StoreName,
  items: readonly { id?: unknown }[],
  updatedAtOf: (item: { id?: unknown }) => string,
): Promise<void> {
  if (items.length === 0) return;
  const tx = db.transaction([store, STORE.syncOutbox], "readwrite");
  const os = tx.objectStore(store);
  const outbox = tx.objectStore(STORE.syncOutbox);
  for (const item of items) {
    os.put(item);
    outbox.put({ entityType: store, entityId: String(item.id), updatedAt: updatedAtOf(item) });
  }
  await txDone(tx);
  notifyDataChanged();
}

/**
 * Этап 3 (T3.5): атомарная запись СУЩНОСТЕЙ ИЗ РАЗНЫХ store в ОДНОЙ
 * IndexedDB-транзакции, каждая — с указателем в sync_outbox.
 * Нужна для операций над долгами: DebtPayment + связанная Transaction
 * (+ авто-закрытие Debt.isClosed) либо пишутся вместе, либо не пишутся
 * вовсе — частичное состояние («платёж есть, операции нет») недопустимо.
 */
export interface MultiStoreEntry {
  store: StoreName;
  item: { id?: unknown };
  entityId: string;
  updatedAt: string;
}

export async function putMultiWithOutbox(db: IDBDatabase, entries: readonly MultiStoreEntry[]): Promise<void> {
  if (entries.length === 0) return;
  const stores = new Set<StoreName>(entries.map((e) => e.store));
  stores.add(STORE.syncOutbox);
  const tx = db.transaction([...stores], "readwrite");
  const outbox = tx.objectStore(STORE.syncOutbox);
  for (const entry of entries) {
    tx.objectStore(entry.store).put(entry.item);
    outbox.put({ entityType: entry.store, entityId: entry.entityId, updatedAt: entry.updatedAt });
  }
  await txDone(tx);
  notifyDataChanged();
}

/** Все элементы outbox в порядке seq (старые первыми). */
export async function outboxEntries(db: IDBDatabase): Promise<SyncOutboxItem[]> {
  const items = await getAll<SyncOutboxItem>(db, STORE.syncOutbox);
  return items.sort((a, b) => a.seq - b.seq);
}

/**
 * Событие «данные изменились» (T2.3 триггер синка): ставится после каждой
 * записи в outbox. Слушателя подключает controller.ts (debounce 3 c → sync).
 *
 * v2.0.0 (B0.2, живой тест v1.8.1): ПОМИМО DOM-события есть синхронный
 * реестр слушателей onDataChanged() — кэш снимка транзакций (repo.ts)
 * инвалидируется через него даже в средах без window (vitest/node) и до
 * любых асинхронных подписок UI.
 */
type DataChangedListener = () => void;
const dataChangedListeners: DataChangedListener[] = [];

/** Подписка на синхронное событие «данные изменились» (без DOM). */
export function onDataChanged(fn: DataChangedListener): void {
  dataChangedListeners.push(fn);
}

export function notifyDataChanged(): void {
  for (const fn of dataChangedListeners) {
    try {
      fn();
    } catch {
      // слушатель кэша не может ломать запись данных
    }
  }
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  try {
    window.dispatchEvent(new Event("kaznachei-data-changed"));
  } catch {
    // событие некритично для целостности данных
  }
}

/** Удаление применённых записей outbox по seq (одна транзакция). */
export async function deleteOutboxBySeq(db: IDBDatabase, seqs: readonly number[]): Promise<void> {
  if (seqs.length === 0) return;
  const tx = db.transaction(STORE.syncOutbox, "readwrite");
  const os = tx.objectStore(STORE.syncOutbox);
  for (const seq of seqs) os.delete(seq);
  await txDone(tx);
}

export async function clearStore(db: IDBDatabase, store: StoreName): Promise<void> {
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).clear();
  await txDone(tx);
  notifyDataChanged();
}

export async function deleteKey(db: IDBDatabase, store: StoreName, key: IDBValidKey): Promise<void> {
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).delete(key);
  await txDone(tx);
  notifyDataChanged();
}

// ---------------------------------------------------------------------------
// Открытие БД и onupgradeneeded
// ---------------------------------------------------------------------------

/** onupgradeneeded: создание/реконструкция store. Снимок legacy — внутри транзакции. */
function upgrade(db: IDBDatabase, tx: IDBTransaction, oldVersion: number): void {
  const existing = () => Array.from(db.objectStoreNames);

  const ensure = (name: string, opts?: IDBObjectStoreParameters, indexes?: [string, string][]) => {
    if (!existing().includes(name)) {
      const s = db.createObjectStore(name, opts);
      for (const [idx, path] of indexes ?? []) s.createIndex(idx, path);
      return s;
    }
    return tx.objectStore(name);
  };

  const backupOpts = { keyPath: "key" };

  // Новые v2-store (не пересекающиеся с legacy).
  ensure(STORE.members, { keyPath: "id" });
  ensure(STORE.devices, { keyPath: "id" });
  ensure(STORE.familySettings, { keyPath: "id" });
  ensure(STORE.localSettings, { keyPath: "deviceId" });
  ensure(STORE.tags, { keyPath: "id" });
  ensure(STORE.recurringRules, { keyPath: "id" }, [["by-next", "startDate"]]);
  ensure(STORE.budgets, { keyPath: "id" }, [["by-month", "monthKey"]]);
  ensure(STORE.goals, { keyPath: "id" });
  ensure(STORE.debts, { keyPath: "id" });
  ensure(STORE.debtPayments, { keyPath: "id" }, [["by-debt", "debtId"]]);
  ensure(STORE.exchangeRates, { keyPath: "id" });
  ensure(STORE.importBatches, { keyPath: "id" });
  ensure(STORE.syncOutbox, { keyPath: "seq", autoIncrement: true });
  ensure(STORE.templates, { keyPath: "id" });
  ensure(STORE.migrationBackup, backupOpts);

  const legacy = V1_STORES.filter((n) => existing().includes(n));
  if (legacy.length === 0) {
    // Чистая установка: создаём v2-store напрямую.
    createEntityStores(db);
    return;
  }

  if (oldVersion < 3) {
    // Снимок legacy в `_migration_backup_v1`, затем пересоздание.
    const backup = tx.objectStore(STORE.migrationBackup);
    let pending = legacy.length;
    const restructure = () => {
      for (const name of ["accounts", "categories", "transactions"] as const) {
        if (existing().includes(name)) db.deleteObjectStore(name);
        const s = db.createObjectStore(name, { keyPath: "id" });
        if (name === "transactions") {
          s.createIndex("by-date", "date");
          s.createIndex("by-account", "accountId");
          s.createIndex("by-category", "categoryId");
          s.createIndex("by-import", "importBatchId");
        }
        if (name === "accounts") s.createIndex("by-name", "name");
        if (name === "categories") s.createIndex("by-type", "type");
      }
      if (existing().includes("recurring")) db.deleteObjectStore("recurring");
      if (existing().includes("settings")) db.deleteObjectStore("settings");
    };
    for (const name of legacy) {
      const getAllReq = tx.objectStore(name).getAll();
      getAllReq.onsuccess = () => {
        backup.put({ key: name, items: getAllReq.result ?? [] });
        pending -= 1;
        if (pending === 0) restructure();
      };
      getAllReq.onerror = () => {
        // T0.5: ошибка чтения снимка должна прервать транзакцию обновления, а не
        // идти дальше: abort откатывает onupgradeneeded целиком, openDb отклоняется,
        // legacy-данные остаются нетронутыми (раньше restructure() удалял store).
        try {
          tx.abort();
        } catch {
          // транзакция уже прервана
        }
      };
    }
  }
}

function createEntityStores(db: IDBDatabase): void {
  const mk = (name: string, indexes?: [string, string][]) => {
    if (db.objectStoreNames.contains(name)) return;
    const s = db.createObjectStore(name, { keyPath: "id" });
    for (const [idx, path] of indexes ?? []) s.createIndex(idx, path);
  };
  mk(STORE.accounts, [["by-name", "name"]]);
  mk(STORE.categories, [["by-type", "type"]]);
  mk(STORE.transactions, [
    ["by-date", "date"],
    ["by-account", "accountId"],
    ["by-category", "categoryId"],
    ["by-import", "importBatchId"],
  ]);
}

export function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const openReq = indexedDB.open(DB_NAME, DB_VERSION);
    openReq.onupgradeneeded = (event) => {
      const db = openReq.result;
      const tx = openReq.transaction;
      if (!tx) return;
      upgrade(db, tx, event.oldVersion);
    };
    openReq.onsuccess = () => resolve(openReq.result);
    openReq.onerror = () => reject(openReq.error ?? new Error("IndexedDB open failed"));
    openReq.onblocked = () => reject(new Error("IndexedDB open blocked: закройте другие вкладки"));
  });
}

// ---------------------------------------------------------------------------
// ensureMigrated: идемпотентная миграция v1 → v2 после открытия
// ---------------------------------------------------------------------------

export interface MigrationResult {
  migrated: boolean; // была ли выполнена трансформация v1-данных
  snapshotAvailable: boolean; // доступен ли снимок для скачивания
  counts?: { accounts: number; categories: number; transactions: number; templates: number; recurring: number; budgets: number };
}

function makeContext(deviceId: string, platform: "android" | "web"): MigrationContext {
  return {
    deviceId,
    platform,
    nowUtc: new Date().toISOString(),
    today: localTodayIso(), // v1.6.0: локальная дата (UTC-срез во Владивостоке до 10:00 давал «вчера»)
    uuid,
  };
}

function backupToDump(entries: MigrationBackupEntry[]): V1Dump {
  const dump: V1Dump = { accounts: [], categories: [], transactions: [], settings: [], recurring: [] };
  for (const e of entries) {
    switch (e.key) {
      case "accounts":
        dump.accounts = e.items as V1Dump["accounts"];
        break;
      case "categories":
        dump.categories = e.items as V1Dump["categories"];
        break;
      case "transactions":
        dump.transactions = e.items as V1Dump["transactions"];
        break;
      case "recurring":
        dump.recurring = e.items as V1Dump["recurring"];
        break;
      case "settings":
        dump.settings = e.items as V1Dump["settings"];
        break;
    }
  }
  return dump;
}

async function readLocalSettings(db: IDBDatabase): Promise<LocalDeviceSettings | undefined> {
  const all = await getAll<LocalDeviceSettings>(db, STORE.localSettings);
  return all[0];
}

async function writeMigrationOutput(db: IDBDatabase, out: MigrationOutput): Promise<void> {
  const entityStores: StoreName[] = [
    STORE.accounts,
    STORE.categories,
    STORE.transactions,
    STORE.recurringRules,
    STORE.budgets,
    STORE.templates,
    STORE.members,
    STORE.devices,
    STORE.familySettings,
    STORE.localSettings,
  ];
  // Единая транзакция на очистку + запись: сбой не оставляет БД наполовину
  // очищенной (раньше каждый store чистился отдельной транзакцией).
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(entityStores, "readwrite");
    const os = (s: StoreName) => tx.objectStore(s);
    for (const s of entityStores) os(s).clear(); // идемпотентность повторного запуска
    os(STORE.members).put(out.member);
    os(STORE.devices).put(out.device);
    os(STORE.familySettings).put(out.familySettings);
    os(STORE.localSettings).put(out.localSettings);
    for (const a of out.accounts) os(STORE.accounts).put(a);
    for (const c of out.categories) os(STORE.categories).put(c);
    for (const t of out.transactions) os(STORE.transactions).put(t);
    for (const t of out.templates) os(STORE.templates).put(t);
    for (const r of out.recurringRules) os(STORE.recurringRules).put(r);
    for (const b of out.budgets) os(STORE.budgets).put(b);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/**
 * Гарантирует наличие v2-данных. Вызывается один раз при старте приложения.
 * - v1-снимок найден → трансформация в v2 (migrated: true);
 * - чистая установка → дефолтные member/device/family_settings/категории/счёт.
 */
export async function ensureMigrated(
  db: IDBDatabase,
  opts: { platform?: "android" | "web" } = {},
): Promise<MigrationResult> {
  const existingLocal = await readLocalSettings(db);
  const backupEntries = await getAll<MigrationBackupEntry>(db, STORE.migrationBackup);

  // T1.2.2: бэкфилл иконок/цветов категорий — идемпотентно при каждом старте
  // (категории без визуала: мигрированные из v1.4.1 или созданные ранее).
  try {
    const cats = await getAll<Category>(db, STORE.categories);
    const changed = backfillCategoryVisuals(cats);
    if (changed.length > 0) await putMany(db, STORE.categories, changed);
  } catch {
    // не критично для работы приложения
  }

  if (existingLocal?.migratedV1) {
    // Миграция уже выполнена. Наличие снимка определяется фактом: в
    // `_migration_backup_v1` есть записи (на чистой установке их нет —
    // раньше здесь ошибочно возвращалось snapshotAvailable: true).
    const snapshotAvailable = backupEntries.some((e) => Array.isArray(e.items) && e.items.length > 0);
    return { migrated: false, snapshotAvailable };
  }

  const platform: "android" | "web" =
    opts.platform ?? (typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent) ? "android" : "web");
  const deviceId = existingLocal?.deviceId ?? uuid();
  const ctx = makeContext(deviceId, platform);

  const hasBackup = backupEntries.some((e) => Array.isArray(e.items) && e.items.length > 0);

  if (hasBackup) {
    const dump = backupToDump(backupEntries);
    const out = migrateV1Dump(dump, ctx);
    await writeMigrationOutput(db, out);
    return {
      migrated: true,
      snapshotAvailable: true,
      counts: {
        accounts: out.accounts.length,
        categories: out.categories.length,
        transactions: out.transactions.length,
        templates: out.templates.length,
        recurring: out.recurringRules.length,
        budgets: out.budgets.length,
      },
    };
  }

  // Чистая установка.
  const out = freshSeed(ctx);
  await writeMigrationOutput(db, out);
  const local: LocalDeviceSettings = { ...out.localSettings, migrationSnapshotAt: null };
  await putOne(db, STORE.localSettings, local);
  return { migrated: false, snapshotAvailable: false };
}

/** Загружает локальные настройки устройства (после ensureMigrated). */
export async function loadLocalSettings(db: IDBDatabase): Promise<LocalDeviceSettings> {
  const local = await readLocalSettings(db);
  if (local) return local;
  throw new Error("LocalDeviceSettings не инициализированы (ensureMigrated не выполнен?)");
}

/** Загружает FamilySettings (singleton id="family_settings"). */
export async function loadFamilySettings(db: IDBDatabase): Promise<FamilySettings> {
  const fs = await getOne<FamilySettings>(db, STORE.familySettings, "family_settings");
  if (!fs) throw new Error("FamilySettings отсутствуют (ensureMigrated не выполнен?)");
  return fs;
}

/**
 * Текущий профиль этого устройства (T2.4): LocalDeviceSettings.currentMemberId;
 * до подключения семьи — единственный Member из миграции.
 */
export async function loadMember(db: IDBDatabase): Promise<Member> {
  const all = await getAll<Member>(db, STORE.members);
  const alive = all.filter((m) => !m.deletedAt);
  if (alive.length === 0) throw new Error("Member отсутствует (ensureMigrated не выполнен?)");
  const local = await loadLocalSettings(db);
  return alive.find((m) => m.id === local.currentMemberId) ?? alive[0];
}

/** Снимок v1 в виде JSON-строки (для скачивания пользователем). */
export async function buildSnapshotJson(db: IDBDatabase): Promise<string> {
  const entries = await getAll<MigrationBackupEntry>(db, STORE.migrationBackup);
  const dump: Record<string, unknown[]> = {};
  for (const e of entries) dump[e.key] = e.items;
  return JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), stores: dump }, null, 2);
}

/** Импорт v1-бэкапа (JSON из «Экспорт бэкапа» v1.4.0) через ту же миграцию T0.5. */
export async function importV1DumpIntoDb(db: IDBDatabase, dump: V1Dump): Promise<MigrationResult> {
  const local = await readLocalSettings(db);
  const platform: "android" | "web" =
    typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent) ? "android" : "web";
  const ctx = makeContext(local?.deviceId ?? uuid(), platform);
  const out = migrateV1Dump(dump, ctx);
  // Снимок импортируемых v1-данных сохраняем как backup (T0.5.3).
  await putMany(db, STORE.migrationBackup, [
    { key: "accounts", items: dump.accounts ?? [] },
    { key: "categories", items: dump.categories ?? [] },
    { key: "transactions", items: dump.transactions ?? [] },
    { key: "recurring", items: dump.recurring ?? [] },
    { key: "settings", items: dump.settings ?? [] },
  ]);
  await writeMigrationOutput(db, out);
  return {
    migrated: true,
    snapshotAvailable: true,
    counts: {
      accounts: out.accounts.length,
      categories: out.categories.length,
      transactions: out.transactions.length,
      templates: out.templates.length,
      recurring: out.recurringRules.length,
      budgets: out.budgets.length,
    },
  };
}

/** Закрытие и удаление БД (Опасная зона). */
export async function deleteDatabase(): Promise<void> {
  const db = globalThis.__kaznacheiDb;
  if (db) db.close();
  globalThis.__kaznacheiDb = undefined;
  if (typeof indexedDB === "undefined") return;
  await new Promise<void>((resolve) => {
    // v2.1.0 (A9): onblocked больше не «молчаливый resolve» — держим промис до
    // 3 с, пока другие вкладки закроют соединение (перезагрузка страницы после
    // deleteDatabase закроет их в любом случае); onerror тоже завершает промис,
    // а не оставляет БД в подвешенном состоянии.
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => done();
    req.onerror = () => done();
    req.onblocked = () => setTimeout(done, 3000);
  });
}

export type { Account, Budget, Category, FamilySettings, LocalDeviceSettings, Member, RecurringRule, SyncOutboxItem, Template, Transaction };
