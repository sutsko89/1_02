/**
 * T3.5 DoD: единая формула остатка долга, авто-закрытие isClosed, привязка к
 * счёту (DebtPayment + Transaction атомарно, debtAction) и устные долги
 * (linkedTxId = null), исключение долговых операций из обычных расходов.
 */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { debtActionFor, debtRemaining, debtRepaidTotal, debtTxType, isDebtClosed } from "@/domain/debts";
import { analyticsTotals } from "@/domain/analytics";
import { openDb, ensureMigrated, deleteDatabase, getAll, STORE, outboxEntries } from "@/db/db";
import { setDb, setRepoContext, saveAccount, saveDebt, saveDebtPayment, listDebtPayments } from "@/db/repo";
import { Transaction } from "@/db/schema";

beforeEach(async () => {
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

const pay = (kind: "repayment" | "increase", amountMinor: number, deletedAt: string | null = null) => ({
  kind,
  amountMinor,
  deletedAt,
});

describe("debtRemaining — единая формула (T3.5.2)", () => {
  const debt = { principalMinor: 10000 };

  it("principal − repayments + increases по !deletedAt", () => {
    expect(debtRemaining(debt, [pay("repayment", 3000), pay("repayment", 2000), pay("increase", 5000)])).toBe(10000);
  });

  it("tombstone-платежи не учитываются", () => {
    expect(debtRemaining(debt, [pay("repayment", 10000), pay("repayment", 9999, "2026-12-01T00:00:00Z")])).toBe(0);
  });

  it("переплата даёт отрицательный остаток", () => {
    expect(debtRemaining(debt, [pay("repayment", 11000)])).toBe(-1000);
  });

  it("isClosed автоматически: remaining <= 0", () => {
    expect(isDebtClosed(0)).toBe(true);
    expect(isDebtClosed(-500)).toBe(true);
    expect(isDebtClosed(1)).toBe(false);
  });

  it("debtRepaidTotal / прогресс погашения", () => {
    expect(debtRepaidTotal([pay("repayment", 3000), pay("increase", 1000), pay("repayment", 2000, "x")])).toBe(3000);
  });
});

describe("тип операции счёта по направлению и виду движения (T3.5.4)", () => {
  it("i_owe: repayment → expense (уходят со счёта), increase → income", () => {
    expect(debtTxType("i_owe", "repayment")).toBe("expense");
    expect(debtTxType("i_owe", "increase")).toBe("income");
  });
  it("owed_to_me: repayment → income (возврат мне), increase → expense (одолжил)", () => {
    expect(debtTxType("owed_to_me", "repayment")).toBe("income");
    expect(debtTxType("owed_to_me", "increase")).toBe("expense");
  });
  it("debtAction: repayment → repayment, increase → adjustment", () => {
    expect(debtActionFor("repayment")).toBe("repayment");
    expect(debtActionFor("increase")).toBe("adjustment");
  });
});

describe("repo: долг СО СЧЁТОМ — DebtPayment + Transaction атомарно (T3.5.3)", () => {
  it("открытие со стартовой операцией debtAction=open", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const { debt, tx } = await saveDebt(
      { direction: "owed_to_me", counterparty: "Иван", principalMinor: 500000, currency: "RUB", accountId: acc.id },
      { createOpenTx: true },
    );
    expect(debt.isClosed).toBe(false);
    expect(tx).not.toBeNull();
    expect(tx!.debtId).toBe(debt.id);
    expect(tx!.debtAction).toBe("open");
    expect(tx!.type).toBe("expense"); // одолжил Ивану — деньги ушли со счёта
    // Outbox: долг и операция в одной транзакции — оба указателя на месте
    const outbox = await outboxEntries(db());
    const types = outbox.map((o) => o.entityType).sort();
    expect(types).toContain("debts");
    expect(types).toContain("transactions");
  });

  it("погашение: DebtPayment + tx (repayment), авто-закрытие isClosed при остатке 0", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const { debt } = await saveDebt(
      { direction: "i_owe", counterparty: "Банк", principalMinor: 100000, currency: "RUB", accountId: acc.id },
      { createOpenTx: false },
    );
    const r1 = await saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 60000, date: "2026-12-20" });
    expect(r1.tx).not.toBeNull();
    expect(r1.tx!.type).toBe("expense");
    expect(r1.tx!.debtAction).toBe("repayment");
    expect("linkedTxId" in (r1.tx as object)).toBe(false); // linkedTxId есть у DebtPayment, не у Transaction
    expect(r1.debt.isClosed).toBe(false);
    const payments = await listDebtPayments(debt.id);
    expect(payments[0].linkedTxId).toBe(r1.tx!.id);

    const r2 = await saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 40000, date: "2026-12-21" });
    expect(r2.debt.isClosed).toBe(true); // 100000 − 60000 − 40000 = 0
    // Атомарность: три записи в outbox (payment, tx, debt)
    const outbox = await outboxEntries(db());
    const debtEntityOutbox = outbox.filter((o) => o.entityType === "debts");
    expect(debtEntityOutbox.length).toBe(3); // создание + 2 обновления isClosed после каждого платежа
    expect(outbox.filter((o) => o.entityType === "debt_payments").length).toBe(2);
    expect(outbox.filter((o) => o.entityType === "transactions").length).toBe(2); // по tx на каждый платёж
  });

  it("увеличение долга: debtAction=adjustment", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const { debt } = await saveDebt({ direction: "owed_to_me", counterparty: "Иван", principalMinor: 100000, currency: "RUB", accountId: acc.id });
    const r = await saveDebtPayment({ debtId: debt.id, kind: "increase", amountMinor: 50000, date: "2026-12-20" });
    expect(r.tx!.debtAction).toBe("adjustment");
    expect(r.tx!.type).toBe("expense"); // снова одолжил — деньги ушли
    expect(r.debt.isClosed).toBe(false);
  });

  it("сумма <= 0 отклоняется", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const { debt } = await saveDebt({ direction: "i_owe", counterparty: "X", principalMinor: 100, currency: "RUB", accountId: acc.id });
    await expect(saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 0, date: "2026-12-20" })).rejects.toThrow(/положительным/);
  });
});

describe("repo: УСТНЫЙ долг (accountId=null) — без Transaction (T3.5.3)", () => {
  it("движения только как DebtPayment с linkedTxId=null", async () => {
    const { debt, tx } = await saveDebt({ direction: "i_owe", counterparty: "Друг", principalMinor: 250000, currency: "RUB", accountId: null });
    expect(tx).toBeNull(); // стартовая операция НЕ создаётся даже с createOpenTx
    const r = await saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 250000, date: "2026-12-20" }, );
    expect(r.tx).toBeNull();
    expect(r.debt.isClosed).toBe(true);
    const payments = await listDebtPayments(debt.id);
    expect(payments).toHaveLength(1);
    expect(payments[0].linkedTxId).toBeNull();
    const txs = await getAll<Transaction>(db(), STORE.transactions);
    expect(txs.filter((t) => t.debtId === debt.id)).toHaveLength(0); // Transaction.accountId всегда string — пустых операций нет
  });
});

describe("долговые операции вне обычных доходов/расходов (T3.3/T3.5.5)", () => {
  it("analyticsTotals: debtId !== null → debtOutflow/debtInflow, expense/income чистые", () => {
    const tx = (p: Partial<Transaction> & { id: string; type: Transaction["type"]; amountMinor: number; debtId: string | null }): Transaction =>
      ({
        currency: "RUB",
        baseCurrencyCode: "RUB",
        exchangeRateToBase: 1,
        accountId: "a",
        toAccountId: null,
        toAmountMinor: null,
        feeMinor: 0,
        categoryId: "c1",
        date: "2026-12-20",
        description: "",
        tagIds: [],
        recurringRuleId: null,
        debtAction: null,
        importBatchId: null,
        createdAt: "",
        receiptId: null,
        deletedAt: null,
        ...p,
      }) as Transaction;
    const totals = analyticsTotals(
      [
        tx({ id: "1", type: "expense", amountMinor: 5000, debtId: null }), // обычный расход
        tx({ id: "2", type: "expense", amountMinor: 10000, debtId: "d1" }), // возврат долга — вне расходов
        tx({ id: "3", type: "income", amountMinor: 7000, debtId: "d2" }), // вернули мне — вне доходов
        tx({ id: "4", type: "income", amountMinor: 20000, debtId: null }),
      ],
      "RUB",
      [],
    );
    expect(totals.expense).toBe(5000);
    expect(totals.income).toBe(20000);
    expect(totals.debtOutflow).toBe(10000);
    expect(totals.debtInflow).toBe(7000);
    expect(totals.expenseTotal).toBe(5000);
  });
});

function db(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("no db");
  return globalThis.__kaznacheiDb;
}

// ---------------------------------------------------------------------------
// v1.8.1 регрессия (P0.3): чекбокс «Создать стартовую операцию» реально работает
// ---------------------------------------------------------------------------
describe("v1.8.1: saveDebt opts.createOpenTx (P0.3)", () => {
  it("счёт + createOpenTx=true → стартовая Transaction создаётся", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const r = await saveDebt(
      { direction: "i_owe", counterparty: "Иван", principalMinor: 500000, currency: "RUB", accountId: acc.id, dueDate: null, description: "" },
      { createOpenTx: true },
    );
    const txs = await getAll<Transaction>(db(), STORE.transactions);
    const open = txs.find((t) => t.debtId === r.debt.id && t.debtAction === "open");
    expect(open).toBeTruthy();
  });

  it("счёт + createOpenTx=false → стартовой Transaction НЕТ (баг v1.8.0: создавалась всегда)", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const r = await saveDebt(
      { direction: "i_owe", counterparty: "Пётр", principalMinor: 300000, currency: "RUB", accountId: acc.id, dueDate: null, description: "" },
      { createOpenTx: false },
    );
    const txs = await getAll<Transaction>(db(), STORE.transactions);
    expect(txs.find((t) => t.debtId === r.debt.id && t.debtAction === "open")).toBeUndefined();
    const payments = await listDebtPayments(r.debt.id);
    expect(payments).toHaveLength(0);
  });

  it("устный долг (без счёта) → стартовой Transaction нет независимо от флага", async () => {
    const r = await saveDebt(
      { direction: "owed_to_me", counterparty: "Анна", principalMinor: 100000, currency: "RUB", accountId: null, dueDate: null, description: "" },
      { createOpenTx: true },
    );
    const txs = await getAll<Transaction>(db(), STORE.transactions);
    expect(txs.find((t) => t.debtId === r.debt.id)).toBeUndefined();
  });
});
