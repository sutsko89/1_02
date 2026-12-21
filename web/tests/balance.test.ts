/** T1.1 DoD: балансы с комиссиями переводов, итоги без transfer, строка комиссий. */
import { describe, expect, it } from "vitest";
import { accountBalance, expensesByCategory, feeInBase, totalsByType, TRANSFER_FEE_CATEGORY_ID } from "@/domain/balance";
import type { Transaction } from "@/db/schema";

function tx(patch: Partial<Transaction> & Pick<Transaction, "type">): Transaction {
  return {
    id: patch.id ?? "tx-1",
    amountMinor: 1000,
    currency: "RUB",
    baseCurrencyCode: "RUB",
    exchangeRateToBase: 1.0,
    accountId: "acc-1",
    toAccountId: null,
    toAmountMinor: null,
    feeMinor: 0,
    categoryId: null,
    date: "2026-12-20",
    description: "",
    tagIds: [],
    recurringRuleId: null,
    debtId: null,
    debtAction: null,
    importBatchId: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    receiptId: null,
    updatedAt: "2026-12-20T00:00:00.000Z",
    deletedAt: null,
    deviceId: "dev",
    authorId: "member",
    ...patch,
  } as Transaction;
}

const acc = (id: string, initial = 0) => ({ id, initialBalanceMinor: initial });

describe("accountBalance — формула T1.1.3", () => {
  it("перевод 10 000 без комиссии: карта −10 000, наличные +10 000", () => {
    const txs = [
      tx({ id: "t1", type: "transfer", accountId: "card", toAccountId: "cash", amountMinor: 1000000 }),
    ];
    expect(accountBalance(acc("card"), txs)).toBe(-1000000);
    expect(accountBalance(acc("cash"), txs)).toBe(1000000);
  });

  it("перевод 10 000 с комиссией 50: карта −10 050, наличные +10 000", () => {
    const txs = [
      tx({ id: "t1", type: "transfer", accountId: "card", toAccountId: "cash", amountMinor: 1000000, feeMinor: 5000 }),
    ];
    expect(accountBalance(acc("card"), txs)).toBe(-1005000);
    expect(accountBalance(acc("cash"), txs)).toBe(1000000);
  });

  it("кросс-валютный перевод: зачисление по toAmountMinor", () => {
    const txs = [
      tx({ id: "t1", type: "transfer", accountId: "rub", toAccountId: "usd", amountMinor: 1000000, currency: "RUB", toAmountMinor: 10000 }),
    ];
    expect(accountBalance(acc("rub"), txs)).toBe(-1000000);
    expect(accountBalance(acc("usd"), txs)).toBe(10000);
  });

  it("tombstone не влияет на баланс", () => {
    const txs = [
      tx({ id: "t1", type: "expense", amountMinor: 5000, deletedAt: "2026-12-21T00:00:00.000Z" }),
    ];
    expect(accountBalance(acc("acc-1"), txs)).toBe(0);
  });

  it("полная формула: initial + доходы − расходы − переводы(c fee) + переводы на счёт", () => {
    const txs = [
      tx({ id: "t1", type: "income", amountMinor: 100000 }),
      tx({ id: "t2", type: "expense", amountMinor: 30000 }),
      tx({ id: "t3", type: "transfer", accountId: "acc-1", toAccountId: "acc-2", amountMinor: 20000, feeMinor: 100 }),
      tx({ id: "t4", type: "transfer", accountId: "acc-2", toAccountId: "acc-1", amountMinor: 5000 }),
    ];
    // 0 + 100000 - 30000 - (20000 + 100) + 5000 = 54900
    expect(accountBalance(acc("acc-1"), txs)).toBe(54900);
    // +20000 (зачисление t3) - 5000 (списание t4) = 15000
    expect(accountBalance(acc("acc-2"), txs)).toBe(15000);
  });
});

describe("totalsByType — переводы исключены, комиссии отдельной строкой", () => {
  it("перевод не меняет доходы/расходы; комиссия учитывается", () => {
    const txs = [
      tx({ id: "t1", type: "income", amountMinor: 50000 }),
      tx({ id: "t2", type: "expense", amountMinor: 20000 }),
      tx({ id: "t3", type: "transfer", accountId: "a", toAccountId: "b", amountMinor: 7000000, feeMinor: 2500 }),
    ];
    const totals = totalsByType(txs);
    expect(totals.income).toBe(50000);
    expect(totals.expense).toBe(20000);
    expect(totals.transferFees).toBe(2500);
    expect(totals.expenseWithFees).toBe(22500);
    expect(totals.net).toBe(50000 - 22500);
  });

  it("feeMinor конвертируется по exchangeRateToBase (half-up)", () => {
    const txs = [
      tx({ id: "t1", type: "transfer", currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 92.65, amountMinor: 100, feeMinor: 15 }),
    ];
    expect(feeInBase(txs[0])).toBe(1390); // 15 * 92.65 = 1389.75 → 1390
    expect(totalsByType(txs).transferFees).toBe(1390);
  });
});

describe("expensesByCategory — строка «Комиссии переводов»", () => {
  it("добавляет __system_transfer_fee__ только если комиссий > 0", () => {
    const withFee = [
      tx({ id: "t1", type: "expense", amountMinor: 10000, categoryId: "cat-1" }),
      tx({ id: "t2", type: "transfer", accountId: "a", toAccountId: "b", amountMinor: 1000, feeMinor: 300 }),
    ];
    const rows = expensesByCategory(withFee);
    expect(rows.find((r) => r.categoryId === TRANSFER_FEE_CATEGORY_ID)?.amountMinor).toBe(300);
    const sum = rows.reduce((acc, r) => acc + r.amountMinor, 0);
    expect(sum).toBe(10300);

    const withoutFee = [tx({ id: "t1", type: "expense", amountMinor: 10000, categoryId: "cat-1" })];
    expect(expensesByCategory(withoutFee).find((r) => r.isSystem)).toBeUndefined();
  });
});
