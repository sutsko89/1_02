/**
 * v2.1.2 (P2 ревью v2.1.1) на уровне repo:
 *  - P2-05: nextRecurringDate — null при исчерпании guard (2000 шагов), а не
 *    устаревшая дата из прошлого;
 *  - P2-06: duplicateTransactionToday после смены базовой валюты не тянет
 *    старый exchangeRateToBase — saveTransaction пересчитывает актуальный курс;
 *  - P2-07: saveDebt / saveDebtPayment отклоняют мягко удалённый счёт
 *    (deletedAt != null).
 */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { openDb, ensureMigrated, deleteDatabase } from "@/db/db";
import type { RecurringRule } from "@/db/schema";
import {
  duplicateTransactionToday,
  nextRecurringDate,
  saveAccount,
  saveCategory,
  saveDebt,
  saveDebtPayment,
  saveManualRate,
  saveTransaction,
  saveFamilySettings,
  deleteAccount,
  setDb,
  setRepoContext,
} from "@/db/repo";

beforeEach(async () => {
  // Полная изоляция тестов: чистая БД на каждый тест.
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

function rule(patch: Partial<RecurringRule>): RecurringRule {
  return {
    id: "rule-1",
    type: "expense",
    amountMinor: 1000,
    currency: "RUB",
    accountId: "acc-1",
    toAccountId: null,
    categoryId: null,
    description: "",
    tagIds: [],
    frequency: "daily",
    interval: 1,
    daysOfWeek: null,
    dayOfMonth: null,
    startDate: "2026-12-01",
    endDate: null,
    lastAppliedDate: null,
    skippedDates: [],
    isPaused: false,
    updatedAt: "2026-12-01T00:00:00.000Z",
    deletedAt: null,
    deviceId: "dev",
    authorId: "member",
    ...patch,
  };
}

describe("P2-05: nextRecurringDate — исчерпание guard", () => {
  it("guard 2000 исчерпан, cursor остался в прошлом → null (раньше возвращалась ПРОШАЯ дата)", async () => {
    // daily с 2020-01-01: до 2026-12-23 ≈ 2547 дней — guard < 2000 шагов
    // заканчивается на дате 2025-…, которая всё ещё ≤ today.
    const stale = rule({ id: "rule-stale", startDate: "2020-01-01" });
    await expect(nextRecurringDate(stale, "2026-12-23")).resolves.toBeNull();
  });

  it("обычное правило — по-прежнему возвращает будущую дату (контроль)", async () => {
    const fresh = rule({ id: "rule-fresh", startDate: "2026-12-01" });
    await expect(nextRecurringDate(fresh, "2026-12-23")).resolves.toBe("2026-12-24");
  });

  it("endDate за пределами achievable-диапазона не мешает null при исчерпании guard", async () => {
    const stale = rule({ id: "rule-stale-end", startDate: "2020-01-01", endDate: "2030-12-31" });
    await expect(nextRecurringDate(stale, "2026-12-23")).resolves.toBeNull();
  });
});

describe("P2-06: duplicateTransactionToday — курс после смены базовой валюты", () => {
  it("при смене базы RUB → EUR дубликат получает АКТУАЛЬНЫЙ курс, а не старый USD→RUB 90", async () => {
    const cat = await saveCategory({ name: "Продукты", type: "expense", icon: "F", color: "#F9A825" });
    const acc = await saveAccount({ name: "Валютный счёт", type: "debit", currency: "USD" });
    await saveManualRate("USD", "RUB", 90);
    const tx = await saveTransaction({
      type: "expense",
      amountMinor: 10000,
      currency: "USD",
      accountId: acc.id,
      categoryId: cat.id,
      date: "2026-06-01",
      description: "курс на момент операции",
    });
    expect(tx.baseCurrencyCode).toBe("RUB");
    expect(tx.exchangeRateToBase).toBe(90);

    // Смена базовой валюты семьи на EUR; появляется актуальный курс USD→EUR.
    await saveFamilySettings({ baseCurrency: "EUR" });
    setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "EUR" });
    await saveManualRate("USD", "EUR", 0.9);

    const dup = await duplicateTransactionToday(tx.id);
    expect(dup.baseCurrencyCode).toBe("EUR");
    // Раньше прокидывался старый exchangeRateToBase = 90 (USD→RUB) при базе EUR.
    expect(dup.exchangeRateToBase).toBe(0.9);
  });

  it("при НЕИЗМЕННОЙ базе сохранённый курс операции прокидывается как раньше (контроль)", async () => {
    const cat = await saveCategory({ name: "Продукты", type: "expense", icon: "F", color: "#F9A825" });
    const acc = await saveAccount({ name: "Валютный счёт", type: "debit", currency: "USD" });
    await saveManualRate("USD", "RUB", 90);
    const tx = await saveTransaction({
      type: "expense",
      amountMinor: 10000,
      currency: "USD",
      accountId: acc.id,
      categoryId: cat.id,
      date: "2026-06-01",
      description: "usd",
    });
    await saveManualRate("USD", "RUB", 100); // курс в справочнике изменился
    const dup = await duplicateTransactionToday(tx.id);
    expect(dup.baseCurrencyCode).toBe("RUB");
    expect(dup.exchangeRateToBase).toBe(90); // снимок исходной операции сохранён
  });
});

describe("P2-07: saveDebt / saveDebtPayment — удалённый счёт", () => {
  it("saveDebt с createOpenTx на мягко удалённом счёте отклоняется", async () => {
    const acc = await saveAccount({ name: "Карта долга", type: "debit", currency: "RUB" });
    await deleteAccount(acc.id);
    await expect(
      saveDebt(
        { direction: "i_owe", counterparty: "Иванов", principalMinor: 500000, currency: "RUB", accountId: acc.id },
        { createOpenTx: true },
      ),
    ).rejects.toThrow(/не найден или удалён/);
  });

  it("saveDebtPayment по долгу на мягко удалённом счёте отклоняется", async () => {
    const acc = await saveAccount({ name: "Карта долга 2", type: "debit", currency: "RUB" });
    const { debt } = await saveDebt(
      { direction: "i_owe", counterparty: "Петров", principalMinor: 300000, currency: "RUB", accountId: acc.id },
      { createOpenTx: true },
    );
    await deleteAccount(acc.id);
    await expect(
      saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 100000, date: "2026-06-01" }),
    ).rejects.toThrow(/не найден или удалён/);
  });

  it("живой счёт по-прежнему работает (контроль)", async () => {
    const acc = await saveAccount({ name: "Карта долга 3", type: "debit", currency: "RUB" });
    const { debt, tx } = await saveDebt(
      { direction: "i_owe", counterparty: "Сидоров", principalMinor: 300000, currency: "RUB", accountId: acc.id },
      { createOpenTx: true },
    );
    expect(tx).not.toBeNull();
    const payment = await saveDebtPayment({ debtId: debt.id, kind: "repayment", amountMinor: 100000, date: "2026-06-01" });
    expect(payment.tx).not.toBeNull();
  });
});
