/**
 * Интеграционный тест: открытие БД v1-структуры через fake-indexeddb →
 * upgrade до v3 → ensureMigrated (снимок в _migration_backup_v1 → v2-записи).
 */
import { describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { ensureMigrated, getAll, getOne, openDb, STORE } from "@/db/db";
import { setRepoContext } from "@/db/repo";
import fixture from "./fixtures/v1_dump_sample.json";
import type { V1Dump } from "@/db/v1";
import type { MigrationBackupEntry } from "@/db/schema";

const dump = fixture as unknown as V1Dump;

let seq = 0;
const fixedUuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

vi.mock("@/db/ids", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/ids")>();
  return {
    ...actual,
    uuid: () => fixedUuid(),
  };
});

async function seedLegacyDb(): Promise<void> {
  // Создаём БД в формате v1.4.0 (version 2) и наполняем её фикстурой.
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open("kaznachei", 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      const cats = db.createObjectStore("categories", { keyPath: "id", autoIncrement: true });
      cats.createIndex("by-type", "type");
      cats.createIndex("by-active", "is_active");
      const txs = db.createObjectStore("transactions", { keyPath: "id", autoIncrement: true });
      txs.createIndex("by-date", "date");
      txs.createIndex("by-type", "type");
      txs.createIndex("by-category", "category_id");
      txs.createIndex("by-template", "is_template");
      db.createObjectStore("settings", { keyPath: "key" });
      const accs = db.createObjectStore("accounts", { keyPath: "id", autoIncrement: true });
      accs.createIndex("by-name", "name");
      accs.createIndex("by-active", "is_active");
      const rec = db.createObjectStore("recurring", { keyPath: "id", autoIncrement: true });
      rec.createIndex("by-next", "next_date");
      rec.createIndex("by-active", "is_active");
    };
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction(
        ["categories", "transactions", "settings", "accounts", "recurring"],
        "readwrite",
      );
      for (const c of dump.categories) tx.objectStore("categories").put(c);
      for (const t of dump.transactions) tx.objectStore("transactions").put(t);
      for (const s of dump.settings ?? []) tx.objectStore("settings").put(s);
      for (const a of dump.accounts ?? []) tx.objectStore("accounts").put(a);
      for (const r of dump.recurring ?? []) tx.objectStore("recurring").put(r);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}

describe("миграция IndexedDB v1.4.0 → v3 (интеграция, fake-indexeddb)", () => {
  it("полный цикл: снимок → v2-записи → идемпотентность", async () => {
    await seedLegacyDb();

    const db = await openDb(); // upgrade 2 → 3 внутри
    const result = await ensureMigrated(db, { platform: "web" });
    expect(result.migrated).toBe(true);
    expect(result.snapshotAvailable).toBe(true);
    expect(result.counts).toEqual({
      accounts: 3,
      categories: 4,
      transactions: 7,
      templates: 2,
      recurring: 3,
      budgets: 2,
    });

    // Снимок v1 сохранён
    const backup = await getAll<MigrationBackupEntry>(db, STORE.migrationBackup);
    const txBackup = backup.find((e) => e.key === "transactions");
    expect(txBackup?.items).toHaveLength(9);

    // Legacy-store удалены
    expect(db.objectStoreNames.contains("recurring")).toBe(false);
    expect(db.objectStoreNames.contains("settings")).toBe(false);

    // v2-записи
    const txs = await getAll(db, STORE.transactions);
    expect(txs).toHaveLength(7);
    const bread = txs.find((t) => (t as { description: string }).description.includes("Хлеб")) as {
      amountMinor: number;
      accountId: string;
      authorId: string;
    };
    expect(bread.amountMinor).toBe(10);

    // accountId обязателен и ссылается на существующий счёт
    const accounts = await getAll<{ id: string }>(db, STORE.accounts);
    const accIds = new Set(accounts.map((a) => a.id));
    for (const t of txs as Array<{ accountId: string; deletedAt: string | null }>) {
      expect(accIds.has(t.accountId)).toBe(true);
      expect(t.deletedAt).toBeNull();
    }

    // FamilySettings singleton
    const fs = await getOne(db, STORE.familySettings, "family_settings");
    expect(fs).toBeDefined();

    // Повторный ensureMigrated — идемпотентен, снимок доступен
    const again = await ensureMigrated(db, { platform: "web" });
    expect(again.migrated).toBe(false);
    expect(again.snapshotAvailable).toBe(true);
    const txsAfter = await getAll(db, STORE.transactions);
    expect(txsAfter).toHaveLength(7);

    // repo-контекст и balance-расчёт
    setRepoContext({ deviceId: "dev", authorId: "member", baseCurrency: "RUB" });
    db.close();
  });

  it("чистая установка: snapshotAvailable = false в том числе на втором запуске", async () => {
    // Удаляем БД первого теста и открываем как чистую установку.
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase("kaznachei");
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });

    const db = await openDb();
    const first = await ensureMigrated(db, { platform: "web" });
    expect(first.migrated).toBe(false);
    expect(first.snapshotAvailable).toBe(false);

    const second = await ensureMigrated(db, { platform: "web" });
    expect(second.migrated).toBe(false);
    expect(second.snapshotAvailable).toBe(false); // раньше ошибочно возвращалось true

    // freshSeed применён, повторный запуск данные не дублирует
    const accs = await getAll(db, STORE.accounts);
    expect(accs).toHaveLength(1);
    const txs = await getAll(db, STORE.transactions);
    expect(txs).toHaveLength(0);
    db.close();
  });
});
