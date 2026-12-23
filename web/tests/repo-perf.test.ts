/**
 * v2.0.0 (B0.2, живой тест v1.8.1): кэш снимка транзакций.
 *  - один getAll → и активные, и tombstones (allIds), и балансы;
 *  - сброс СТРОГО по notifyDataChanged(): любая мутация (putWithOutbox,
 *    putOne/putMany, delete) и синк-пул инвалидируют кэш синхронно;
 *  - balancesFromTransactions совпадает с balancesForAccounts.
 */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { deleteDatabase, ensureMigrated, openDb, putMany, STORE } from "@/db/db";
import {
  balancesForAccounts,
  balancesFromTransactions,
  listAllTransactionIds,
  listTransactions,
  loadTxSnapshot,
  saveAccount,
  saveCategory,
  saveTransaction,
  setDb,
  setRepoContext,
} from "@/db/repo";

beforeEach(async () => {
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

async function setup(): Promise<{ accountId: string; categoryId: string }> {
  const account = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
  const category = await saveCategory({ name: "Продукты", type: "expense", icon: "🛒", color: "#F9A825" });
  await saveTransaction({
    type: "expense",
    amountMinor: 15050,
    currency: "RUB",
    accountId: account.id,
    categoryId: category.id,
    date: "2026-12-20",
    description: "Покупка",
  });
  return { accountId: account.id, categoryId: category.id };
}

describe("B0.2 — loadTxSnapshot (один getAll вместо повторных сканов)", () => {
  it("снимок содержит активные операции, tombstones и полный набор id", async () => {
    const { accountId } = await setup();
    const first = (await listTransactions({}))[0];
    await saveTransaction({
      type: "income",
      amountMinor: 50000,
      currency: "RUB",
      accountId,
      categoryId: null,
      date: "2026-12-21",
      description: "Зарплата",
    });
    await saveTransaction({
      type: "expense",
      amountMinor: 1000,
      currency: "RUB",
      accountId,
      categoryId: null,
      date: "2026-12-22",
      description: "Удаляемая",
    });
    const all = await listTransactions({});
    const doomed = all.find((t) => t.description === "Удаляемая")!;
    const { deleteTransaction } = await import("@/db/repo");
    await deleteTransaction(doomed.id);

    const snapshot = await loadTxSnapshot();
    // 2 активных + 1 tombstone
    expect(snapshot.active.length).toBe(2);
    expect(snapshot.all.length).toBe(3);
    expect(snapshot.allIds.size).toBe(3);
    expect(snapshot.allIds.has(doomed.id)).toBe(true);
    expect(snapshot.allIds.has(first.id)).toBe(true);
    expect(accountId).toBeDefined();
    expect(typeof first.id).toBe("string");
  });

  it("кэш инвалидируется после мутации: новый снимок видит свежую запись", async () => {
    const { accountId } = await setup();
    const before = await loadTxSnapshot();
    expect(before.active.length).toBe(1);
    await saveTransaction({
      type: "expense",
      amountMinor: 2000,
      currency: "RUB",
      accountId,
      categoryId: null,
      date: "2026-12-23",
      description: "Свежая",
    });
    const after = await loadTxSnapshot();
    expect(after.active.length).toBe(2);
    expect(after.active.some((t) => t.description === "Свежая")).toBe(true);
  });

  it("кэш инвалидируется прямым putMany (синк-пул/восстановление бэкапа)", async () => {
    const { accountId } = await setup();
    const before = await loadTxSnapshot();
    expect(before.active.length).toBe(1);
    await putMany(globalThis.__kaznacheiDb!, STORE.transactions, [
      {
        ...(before.active[0] as unknown as Record<string, unknown>),
        id: "raw-1",
        description: "Из синк-пула",
        updatedAt: new Date().toISOString(),
      },
    ]);
    const after = await loadTxSnapshot();
    expect(after.allIds.has("raw-1")).toBe(true);
    expect(after.active.some((t) => t.id === "raw-1")).toBe(true);
  });

  it("listAllTransactionIds из снимка включает tombstones (без воскрешения)", async () => {
    const { accountId } = await setup();
    const txs = await listTransactions({});
    const { deleteTransaction } = await import("@/db/repo");
    await deleteTransaction(txs[0].id);
    const ids = await listAllTransactionIds();
    expect(ids.has(txs[0].id)).toBe(true);
    expect(accountId).toBeDefined();
  });
});

describe("B0.2 — balancesFromTransactions совпадает с balancesForAccounts", () => {
  it("балансы по снимку = балансы по отдельному чтению (включая transfer с комиссией)", async () => {
    const { accountId, categoryId } = await setup();
    const { saveAccount } = await import("@/db/repo");
    const cash = await saveAccount({ name: "Наличные", type: "cash", currency: "RUB" });
    await saveTransaction({
      type: "transfer",
      amountMinor: 10000,
      currency: "RUB",
      accountId,
      toAccountId: cash.id,
      toAmountMinor: 10000,
      feeMinor: 500,
      categoryId: null,
      date: "2026-12-22",
      description: "Снятие",
    });
    await saveTransaction({
      type: "expense",
      amountMinor: 3000,
      currency: "RUB",
      accountId,
      categoryId,
      date: "2026-12-22",
      description: "Ещё трата",
    });
    const accounts = [await (await import("@/db/repo")).listAccounts().then((a) => a)];
    const snapshot = await loadTxSnapshot();
    const fromSnapshot = balancesFromTransactions(accounts[0], snapshot.all);
    const viaDb = await balancesForAccounts(accounts[0]);
    expect(fromSnapshot.get(accountId)).toBe(viaDb.get(accountId));
    expect(fromSnapshot.get(cash.id)).toBe(viaDb.get(cash.id));
    // Формула T1.1 (нет доходов): −15050 − 3000 − (10000 + 500) = −28550
    const expectedCard = -(15050 + 3000 + 10500);
    expect(fromSnapshot.get(accountId)).toBe(expectedCard);
    expect(fromSnapshot.get(cash.id)).toBe(10000);
  });
});
