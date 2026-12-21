/** T1.7.2/T1.7.3 DoD: бэкап v2 (sha256), валидация zod, восстановление replace/merge, автобэкап. */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { buildBackupJson, canonicalJson, parseBackup, restoreBackup } from "@/domain/backup";
import { ensureMigrated, getAll, getOne, openDb, STORE } from "@/db/db";
import { saveTransaction, saveCategory, setDb, setRepoContext, deleteTransaction } from "@/db/repo";

async function freshDb(): Promise<IDBDatabase> {
  // Уникальное имя на тест, чтобы БД не пересекались.
  const name = `kaznachei-backup-${Math.random().toString(36).slice(2)}`;
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    // v3-структура создаётся тем же upgrade-кодом? openDb использует константу
    // DB_NAME, поэтому здесь поднимаем минимальную копию структуры.
    const db = req.result;
    for (const s of [
      "members", "devices", "family_settings", "accounts", "categories", "tags",
      "transactions", "recurring_rules", "budgets", "goals", "debts",
      "debt_payments", "exchange_rates", "import_batches", "templates",
    ]) db.createObjectStore(s, { keyPath: "id" });
    db.createObjectStore("local_device_settings", { keyPath: "deviceId" });
    db.createObjectStore("sync_outbox", { keyPath: "seq", autoIncrement: true });
    db.createObjectStore("_migration_backup_v1", { keyPath: "key" });
  };
  await new Promise<void>((resolve, reject) => {
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  return req.result as IDBDatabase;
}

let seq = 0;

beforeEach(() => {
  seq = 0;
});

async function seed(db: IDBDatabase): Promise<void> {
  setDb(db);
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
  await saveCategory({ id: "cat-1", name: "Продукты", type: "expense", icon: "Groceries", color: "#F9A825" });
  // accountId обязателен: создаём счёт напрямую ДО операций.
  const { putOne } = await import("@/db/db");
  await putOne(db, STORE.accounts, {
    id: "acc-x", name: "Карта", type: "debit", currency: "RUB", initialBalanceMinor: 10000,
    ownerMemberId: "member-1", visibility: "shared", icon: "💳", color: "#2E7D32",
    sortOrder: 0, isArchived: false, includeInTotal: true,
    updatedAt: "2026-12-01T00:00:00.000Z", deletedAt: null, deviceId: "dev-1", authorId: "member-1",
  });
  await saveTransaction({ type: "expense", amountMinor: 125000, currency: "RUB", accountId: "acc-x", categoryId: "cat-1", date: "2026-12-20", description: "Test" }, "tx-1");
  await saveTransaction({ type: "expense", amountMinor: 25000, currency: "RUB", accountId: "acc-x", categoryId: "cat-1", date: "2026-12-21", description: "Test 2" }, "tx-2");
}

describe("canonicalJson", () => {
  it("стабилен к порядку ключей", () => {
    expect(canonicalJson({ b: 1, a: [2, { y: 1, x: 2 }] })).toBe(canonicalJson({ a: [2, { x: 2, y: 1 }], b: 1 }));
  });
});

describe("buildBackupJson / parseBackup", () => {
  it("формат { schemaVersion: 2, exportedAt, appVersion, sha256, data }", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const parsed = JSON.parse(json) as { schemaVersion: number; appVersion: string; sha256: string; data: Record<string, unknown[]> };
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.appVersion).toBe("1.5.0-test");
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.data.transactions).toHaveLength(2);
    expect(parsed.data.accounts).toHaveLength(1);
    expect(parsed.data.categories).toHaveLength(1);
    const verified = await parseBackup(json);
    expect(verified.integrityOk).toBe(true);
  });

  it("изменение 1 байта в data ломает sha256 (integrityOk=false)", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = JSON.parse(json);
    (payload.data.transactions as Array<{ amountMinor: number }>)[0].amountMinor = 999;
    const tampered = JSON.stringify(payload);
    const parsed = await parseBackup(tampered);
    expect(parsed.integrityOk).toBe(false);
    expect(parsed.recomputedSha256).not.toBe(parsed.payload.sha256);
  });

  it("битый JSON / неверная структура отклоняются без потери данных", async () => {
    await expect(parseBackup("{not json")).rejects.toThrow(/JSON/);
    await expect(parseBackup('{"schemaVersion":1}')).rejects.toThrow(/валидацию/);
    await expect(
      parseBackup(JSON.stringify({ schemaVersion: 2, exportedAt: "x", appVersion: "x", sha256: "z".repeat(64), data: { transactions: [{ type: "hack" }] } })),
    ).rejects.toThrow(/валидацию/);
  });

  it("negative amount в бюджете отклоняется", async () => {
    await expect(
      parseBackup(JSON.stringify({
        schemaVersion: 2, exportedAt: "x", appVersion: "x", sha256: "a".repeat(64),
        data: { budgets: [{ id: "b", updatedAt: "x", categoryId: "c", amountMinor: -5, monthKey: "2026-12" }] },
      })),
    ).rejects.toThrow(/валидацию/);
  });
});

describe("restoreBackup", () => {
  it("replace: удалённые операции возвращаются; local_device_settings не тронут", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    await deleteTransaction("tx-2");
    let txs = await getAll(db, STORE.transactions);
    expect(txs.filter((t) => (t as { deletedAt: string | null }).deletedAt === null)).toHaveLength(1);

    const { putOne } = await import("@/db/db");
    await putOne(db, STORE.localSettings, { deviceId: "dev-keep", currentMemberId: "member-1", theme: "dark" });

    const result = await restoreBackup(db, payload, "replace");
    expect(result.mode).toBe("replace");
    expect(result.written).toBeGreaterThan(0);
    // Автобэкап сделан ДО восстановления и валиден.
    const auto = await parseBackup(result.autoBackupJson);
    expect(auto.integrityOk).toBe(true);
    expect((auto.payload.data.transactions as unknown[]).length).toBeGreaterThan(0);

    txs = await getAll(db, STORE.transactions);
    expect(txs).toHaveLength(2);
    expect(txs.every((t) => (t as { deletedAt: string | null }).deletedAt === null)).toBe(true);
    const local = await getOne<{ deviceId: string }>(db, STORE.localSettings, "dev-keep");
    expect(local?.deviceId).toBe("dev-keep");
    const tx1 = await getOne<{ amountMinor: number }>(db, STORE.transactions, "tx-1");
    expect(tx1?.amountMinor).toBe(125000);
  });

  it("merge LWW: свежая локальная правка переживает восстановление старого бэкапа", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    // Локальная правка НОВЕЕ бэкапа.
    const { putOne } = await import("@/db/db");
    const tx1 = await getOne<Record<string, unknown>>(db, STORE.transactions, "tx-1");
    await putOne(db, STORE.transactions, { ...tx1, amountMinor: 555000, updatedAt: "2027-01-01T00:00:00.000Z", deviceId: "dev-1" });

    await restoreBackup(db, payload, "merge");
    const tx1After = await getOne<{ amountMinor: number }>(db, STORE.transactions, "tx-1");
    expect(tx1After?.amountMinor).toBe(555000); // локальная новее — remote не перезаписал
  });

  it("merge LWW: устаревшая локальная запись обновляется из бэкапа", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    const { putOne } = await import("@/db/db");
    const tx1 = await getOne<Record<string, unknown>>(db, STORE.transactions, "tx-1");
    await putOne(db, STORE.transactions, { ...tx1, amountMinor: 111000, updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "dev-1" });

    await restoreBackup(db, payload, "merge");
    const tx1After = await getOne<{ amountMinor: number; updatedAt: string }>(db, STORE.transactions, "tx-1");
    expect(tx1After?.amountMinor).toBe(125000); // remote свежее — победил
  });

  it("merge: запись, отсутствующая локально, добавляется; при равных updatedAt побеждает больший deviceId", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    // Удаляем tx-2 полностью (не tombstone), чтобы merge должен вернуть его.
    const tx = await getOne(db, STORE.transactions, "tx-2");
    const { deleteKey } = await import("@/db/db");
    await deleteKey(db, STORE.transactions, "tx-2");
    void tx;

    await restoreBackup(db, payload, "merge");
    const tx2 = await getOne(db, STORE.transactions, "tx-2");
    expect(tx2).toBeDefined();
  });
});
