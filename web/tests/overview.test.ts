/**
 * T3.1 DoD: виджет «Свободно до зарплаты» — режим по бюджету, fallback по
 * ликвидным счетам (исключение savings/credit/debt), учёт recurring и feeMinor,
 * ScopeFilter, daysLeft и подписи.
 */
import { describe, expect, it } from "vitest";
import {
  dayMonthShort,
  daysLeftInPeriod,
  diffCalendarDays,
  freeToSpend,
  plannedOccurrences,
  type FreeToSpendInput,
} from "@/domain/overview";
import { getBudgetPeriod } from "@/domain/budgets";
import { Account, Budget, RecurringRule, ScopeFilter } from "@/db/schema";

const baseMeta = {
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
  deviceId: "dev-1",
  authorId: "member-1",
};

const account = (p: {
  id: string;
  type: Account["type"];
  initialBalanceMinor?: number;
  visibility?: Account["visibility"];
  ownerMemberId?: string;
  includeInTotal?: boolean;
  currency?: string;
}): Account =>
  ({
    id: p.id,
    name: p.id,
    type: p.type,
    currency: p.currency ?? "RUB",
    initialBalanceMinor: p.initialBalanceMinor ?? 0,
    ownerMemberId: p.ownerMemberId ?? "member-1",
    visibility: p.visibility ?? "shared",
    icon: "💳",
    color: "#2E7D32",
    sortOrder: 0,
    isArchived: false,
    includeInTotal: p.includeInTotal ?? true,
    ...baseMeta,
  }) as Account;

const ACC = {
  cash: () => account({ id: "acc-cash", type: "cash", initialBalanceMinor: 5000 }),
  debit: () => account({ id: "acc-debit", type: "debit", initialBalanceMinor: 20000 }),
  savings: () => account({ id: "acc-savings", type: "savings", initialBalanceMinor: 100000 }),
  credit: () => account({ id: "acc-credit", type: "credit", initialBalanceMinor: -5000 }),
  debt: () => account({ id: "acc-debt", type: "debt", initialBalanceMinor: 30000 }),
};

function budget(categoryId: string, amountMinor: number, monthKey = "2026-12"): Budget {
  return {
    id: `b-${categoryId}`,
    categoryId,
    amountMinor,
    currency: "RUB",
    periodStartDay: 1,
    monthKey,
    rolloverEnabled: false,
    isLocked: false,
    ...baseMeta,
  } as Budget;
}

function rule(p: Partial<RecurringRule> & { id: string; amountMinor: number; startDate: string }): RecurringRule {
  return {
    type: "expense",
    currency: "RUB",
    accountId: "acc-debit",
    toAccountId: null,
    categoryId: "cat-1",
    description: p.id,
    frequency: "monthly",
    interval: 1,
    daysOfWeek: null,
    dayOfMonth: 25,
    endDate: null,
    lastAppliedDate: null,
    skippedDates: [],
    isPaused: false,
    ...baseMeta,
    ...p,
  } as RecurringRule;
}

const expense = (p: { id: string; amountMinor: number; date: string; feeMinor?: number; deletedAt?: string | null; debtId?: string | null; type?: "income" | "expense" | "transfer"; accountId?: string; toAccountId?: string | null; categoryId?: string | null }) => ({
  id: p.id,
  type: p.type ?? "expense",
  amountMinor: p.amountMinor,
  currency: "RUB",
  baseCurrencyCode: "RUB",
  exchangeRateToBase: 1,
  accountId: p.accountId ?? "acc-debit",
  toAccountId: p.toAccountId ?? null,
  toAmountMinor: null,
  feeMinor: p.feeMinor ?? 0,
  categoryId: p.categoryId ?? "cat-1",
  date: p.date,
  description: "",
  tagIds: [],
  recurringRuleId: null,
  debtId: p.debtId ?? null,
  debtAction: null,
  importBatchId: null,
  createdAt: "2026-12-20T09:00:00.000Z",
  receiptId: null,
  deletedAt: p.deletedAt ?? null,
});

function input(p: Partial<FreeToSpendInput> & { balances?: Map<string, number> }): FreeToSpendInput {
  const accounts = p.accounts ?? [ACC.cash(), ACC.debit()];
  const balances =
    p.balances ??
    new Map(accounts.map((a) => [a.id, (a as { initialBalanceMinor: number }).initialBalanceMinor]));
  return {
    today: "2026-12-20",
    settings: { budgetPeriodStartDay: 1, baseCurrency: "RUB" },
    budgets: [],
    transactions: [],
    rules: [],
    accounts,
    balances,
    rates: [],
    scope: "shared_and_mine",
    currentMemberId: "member-1",
    ...p,
  };
}

describe("diffCalendarDays / daysLeft (T3.1.2)", () => {
  it("разница календарных дней", () => {
    expect(diffCalendarDays("2026-12-20", "2026-12-31")).toBe(11);
    expect(diffCalendarDays("2026-12-31", "2027-01-02")).toBe(2);
  });

  it("daysLeft включает сегодня, минимум 1", () => {
    const period = getBudgetPeriod("2026-12-20", 1);
    expect(daysLeftInPeriod(period, "2026-12-20")).toBe(12); // 20..31 декабря
    expect(daysLeftInPeriod(period, "2026-12-31")).toBe(1);
    // today ПОСЛЕ конца периода (сменили startDay) — минимум 1 день
    const jan = getBudgetPeriod("2027-01-15", 1);
    expect(daysLeftInPeriod(jan, "2027-02-10")).toBe(1); // max(1, −9)
  });

  it("подписи режимов", () => {
    expect(dayMonthShort("2026-12-31")).toBe("31 дек");
  });
});

describe("plannedOccurrences (T3.1.2/T3.2)", () => {
  it("регулярный expense после today до конца периода, без уже применённых", () => {
    const rules = [rule({ id: "r1", amountMinor: 10000, startDate: "2026-01-25", dayOfMonth: 25 })];
    const txIds = new Set(["rec:r1:2026-12-25"]); // 25 декабря уже применён
    const planned = plannedOccurrences(rules, "2026-12-20", "2026-12-31", txIds);
    // 25.12 применён (пропущен), до 31.12 новых monthly-дат нет
    expect(planned).toHaveLength(0);
  });

  it("неприменённый платёж в (today..to] учитывается ровно один раз", () => {
    const rules = [rule({ id: "r2", amountMinor: 5000, startDate: "2026-01-28", dayOfMonth: 28 })];
    const planned = plannedOccurrences(rules, "2026-12-20", "2026-12-31", new Set());
    expect(planned).toEqual([
      expect.objectContaining({ ruleId: "r2", date: "2026-12-28", amountMinor: 5000, type: "expense" }),
    ]);
  });

  it("skippedDates и пауза исключаются", () => {
    const r = rule({ id: "r3", amountMinor: 5000, startDate: "2026-01-28", dayOfMonth: 28, skippedDates: ["2026-12-28"] });
    expect(plannedOccurrences([r], "2026-12-20", "2026-12-31", new Set())).toHaveLength(0);
    const paused = rule({ id: "r4", amountMinor: 5000, startDate: "2026-01-28", dayOfMonth: 28, isPaused: true });
    expect(plannedOccurrences([paused], "2026-12-20", "2026-12-31", new Set())).toHaveLength(0);
  });
});

describe("freeToSpend — режим по бюджету (T3.1.2)", () => {
  it("__total__ бюджет: лимит − расходы (с feeMinor) − оставшиеся recurring", () => {
    const result = freeToSpend(
      input({
        budgets: [budget("__total__", 100000)],
        transactions: [
          expense({ id: "t1", amountMinor: 30000, date: "2026-12-05" }),
          expense({ id: "t2", amountMinor: 10000, date: "2026-12-10" }),
          // перевод с комиссией 200 — входит в spentSoFar через feeMinor
          expense({ id: "t3", amountMinor: 50000, date: "2026-12-11", type: "transfer", accountId: "acc-debit", toAccountId: "acc-cash", feeMinor: 200 }),
          // долг (debtId) — исключён из обычных расходов
          expense({ id: "t4", amountMinor: 7000, date: "2026-12-12", debtId: "debt-1" }),
          // удалённая — исключена
          expense({ id: "t5", amountMinor: 5000, date: "2026-12-13", deletedAt: "2026-12-14T00:00:00Z" }),
        ],
        rules: [rule({ id: "r-planned", amountMinor: 8000, startDate: "2026-01-28", dayOfMonth: 28 })],
      }),
    );
    expect(result.mode).toBe("budget");
    expect(result.totalLimit).toBe(100000);
    expect(result.spentSoFar).toBe(40200); // 30000 + 10000 + fee 200; долг/удалённая/перевод — нет
    expect(result.remainingPlanned).toBe(8000);
    expect(result.freeToSpend).toBe(51800);
    expect(result.safePerDay).toBe(Math.floor(51800 / 12)); // daysLeft = 12
    expect(result.label).toBe("по бюджету до 31 дек (12 дн.)");
    expect(result.currency).toBe("RUB");
  });

  it("нет __total__, но есть бюджеты категорий → лимит = сумма лимитов категорий", () => {
    const result = freeToSpend(
      input({
        budgets: [budget("cat-food", 60000), budget("cat-transport", 20000)],
        transactions: [expense({ id: "t1", amountMinor: 15000, date: "2026-12-05", categoryId: "cat-food" })],
      }),
    );
    expect(result.mode).toBe("budget");
    expect(result.totalLimit).toBe(80000);
    expect(result.spentSoFar).toBe(15000);
    expect(result.freeToSpend).toBe(65000);
    expect(result.safePerDay).toBe(Math.floor(65000 / 12));
  });

  it("расчётный период от startDay=10: траты периода [from..to] учитываются", () => {
    const result = freeToSpend(
      input({
        today: "2026-12-20",
        settings: { budgetPeriodStartDay: 10, baseCurrency: "RUB" },
        budgets: [budget("__total__", 50000, "2026-12")],
        transactions: [
          // 2026-12-05 входит в ПРЕДЫДУЩИЙ период (2026-11-10..2026-12-09) — не считается
          expense({ id: "t-old", amountMinor: 5000, date: "2026-12-05" }),
          expense({ id: "t-cur", amountMinor: 10000, date: "2026-12-15" }),
        ],
      }),
    );
    expect(result.period.monthKey).toBe("2026-12");
    expect(result.period.from).toBe("2026-12-10");
    expect(result.spentSoFar).toBe(10000);
    expect(result.freeToSpend).toBe(40000);
    // daysLeft: 2026-12-20 → 2027-01-09 = 20 + 1
    expect(result.daysLeft).toBe(21);
    expect(result.safePerDay).toBe(Math.floor(40000 / 21));
  });

  it("safePerDay при перерасходе отрицательный (Math.floor)", () => {
    const result = freeToSpend(
      input({ budgets: [budget("__total__", 10000)], transactions: [expense({ id: "t1", amountMinor: 12500, date: "2026-12-05" })] }),
    );
    expect(result.freeToSpend).toBe(-2500);
    expect(result.safePerDay).toBe(-209); // Math.floor(-2500 / 12) = −208.33 → −209
  });
});

describe("freeToSpend — fallback по ликвидным счетам (T3.1.2)", () => {
  it("savings/credit/debt ИСКЛЮЧЕНЫ; учитываются cash/debit с includeInTotal", () => {
    const accounts = [ACC.cash(), ACC.debit(), ACC.savings(), ACC.credit(), ACC.debt()];
    const balances = new Map([
      ["acc-cash", 5000],
      ["acc-debit", 20000],
      ["acc-savings", 100000], // исключить
      ["acc-credit", -5000], // исключить
      ["acc-debt", 30000], // исключить
    ]);
    const result = freeToSpend(input({ accounts, balances, rules: [rule({ id: "r", amountMinor: 3000, startDate: "2026-01-28", dayOfMonth: 28 })] }));
    expect(result.mode).toBe("liquid");
    expect(result.totalLimit).toBe(25000); // 5000 + 20000
    expect(result.remainingPlanned).toBe(3000);
    expect(result.freeToSpend).toBe(22000);
    expect(result.safePerDay).toBe(Math.floor(22000 / 12));
    expect(result.label).toBe("по картам и наличным до 31 дек (12 дн.)");
    expect(result.currency).toBe("RUB");
  });

  it("счёт с includeInTotal=false не входит в ликвидный остаток", () => {
    const accounts = [ACC.cash(), account({ id: "acc-hidden", type: "debit", initialBalanceMinor: 999999, includeInTotal: false })];
    const balances = new Map([
      ["acc-cash", 5000],
      ["acc-hidden", 999999],
    ]);
    const result = freeToSpend(input({ accounts, balances }));
    expect(result.totalLimit).toBe(5000);
    expect(result.freeToSpend).toBe(5000);
  });

  it("ScopeFilter mine_only скрывает чужой личный счёт", () => {
    const foreign = account({ id: "acc-foreign", type: "debit", initialBalanceMinor: 777000, visibility: "personal", ownerMemberId: "member-2" });
    const accounts = [ACC.cash(), foreign];
    const balances = new Map([
      ["acc-cash", 5000],
      ["acc-foreign", 777000],
    ]);
    const result = freeToSpend(input({ accounts, balances, scope: "mine_only" as ScopeFilter }));
    expect(result.totalLimit).toBe(5000);
    const allFamily = freeToSpend(input({ accounts, balances, scope: "all_family" as ScopeFilter }));
    expect(allFamily.totalLimit).toBe(782000);
  });

  it("fallback активен только если на период нет бюджетов", () => {
    // Бюджет ДРУГОГО периода — не активирует режим бюджета
    const result = freeToSpend(input({ budgets: [budget("__total__", 99999, "2026-11")] }));
    expect(result.mode).toBe("liquid");
  });
});

describe("freeToSpend — мультивалютность (T3.1/T3.6)", () => {
  it("USD-счёт конвертируется в базовую валюту по курсу", () => {
    const usd: Account = { ...ACC.debit(), id: "acc-usd", currency: "USD" };
    const accounts = [ACC.cash(), usd];
    const balances = new Map([
      ["acc-cash", 10000],
      ["acc-usd", 10000], // $100
    ]);
    const result = freeToSpend(
      input({
        accounts,
        balances,
        rates: [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "auto" }],
      }),
    );
    expect(result.totalLimit).toBe(10000 + 900000);
  });

  it("manual-курс приоритетнее auto (T3.6.2)", () => {
    const usd: Account = { ...ACC.debit(), id: "acc-usd", currency: "USD" };
    const result = freeToSpend(
      input({
        accounts: [usd],
        balances: new Map([["acc-usd", 10000]]),
        rates: [
          { fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "auto" },
          { fromCurrency: "USD", toCurrency: "RUB", rate: 100, source: "manual" },
        ],
      }),
    );
    expect(result.totalLimit).toBe(1000000);
  });
});

// ---------------------------------------------------------------------------
// v1.8.1 регрессия (P0.2/P1.4)
// ---------------------------------------------------------------------------
describe("v1.8.1: расчётный месяц при startDay>1 (P0.2)", () => {
  it("today 2026-12-05, startDay=15 → месяц НАЧАЛА периода 2026-11: бюджет найден, режим budget", () => {
    // Баг v1.8.0: компонент брал monthKey = today.slice(0,7) = "2026-12" и не
    // находил бюджет периода 2026-11-15..2026-12-14 → молча уходил в fallback.
    const period = getBudgetPeriod("2026-12-05", 15);
    expect(period.monthKey).toBe("2026-11");
    expect(period.from).toBe("2026-11-15");
    expect(period.to).toBe("2026-12-14");
    const result = freeToSpend(
      input({
        today: "2026-12-05",
        settings: { budgetPeriodStartDay: 15, baseCurrency: "RUB" },
        budgets: [budget("__total__", 60000, "2026-11")],
        transactions: [expense({ id: "t1", amountMinor: 10000, date: "2026-12-01" })],
      }),
    );
    expect(result.mode).toBe("budget");
    expect(result.totalLimit).toBe(60000);
    expect(result.spentSoFar).toBe(10000);
    expect(result.remainingPlanned).toBe(0);
    expect(result.freeToSpend).toBe(50000);
    expect(result.daysLeft).toBe(10); // 05..14 декабря включительно
    expect(result.label).toBe("по бюджету до 14 дек (10 дн.)");
  });

  it("границы периода startDay=15: трата до 15.11 (в прошлом периоде) не считается", () => {
    const result = freeToSpend(
      input({
        today: "2026-12-05",
        settings: { budgetPeriodStartDay: 15, baseCurrency: "RUB" },
        budgets: [budget("__total__", 60000, "2026-11")],
        transactions: [
          expense({ id: "t-old", amountMinor: 9999, date: "2026-11-14" }), // прошлый период
          expense({ id: "t-in", amountMinor: 10000, date: "2026-11-15" }), // первый день периода
        ],
      }),
    );
    expect(result.spentSoFar).toBe(10000);
  });
});

describe("v1.8.1: allTransactionIds без воскрешения (P1.4)", () => {
  it("tombstone автоплатежа в allTransactionIds исключает его из remainingPlanned", () => {
    const resurrected = freeToSpend(
      input({
        rules: [rule({ id: "r-del", amountMinor: 4000, startDate: "2026-01-28", dayOfMonth: 28 })],
        transactions: [],
        // Как раньше (id только из факта): прогноз «воскрешал» удалённый автоплатёж
      }),
    );
    expect(resurrected.remainingPlanned).toBe(4000);
    const fixed = freeToSpend(
      input({
        rules: [rule({ id: "r-del", amountMinor: 4000, startDate: "2026-01-28", dayOfMonth: 28 })],
        transactions: [],
        allTransactionIds: new Set(["rec:r-del:2026-12-28"]), // tombstone
      }),
    );
    expect(fixed.remainingPlanned).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// v2.1.1 — хвосты C18 (обзор): бюджет без курса пропускается,
// remainingPlanned fallback-режима по ScopeFilter
// ---------------------------------------------------------------------------

describe("v2.1.1 (C18): лимиты без курса пропускаются, remainingPlanned по scope", () => {
  it("режим бюджета: категория без курса НЕ складывается 1:1 (пропуск + счётчик)", () => {
    // Два бюджета периода: RUB 10000 и USD 5000; курса USD→RUB НЕТ.
    const usdBudget: Budget = { ...budget("cat-usd", 5000), currency: "USD" };
    const result = freeToSpend(
      input({ budgets: [budget("cat-rub", 10000), usdBudget] }),
    );
    expect(result.mode).toBe("budget");
    // Раньше: 10000 + 5000 = 15000 (смешение валют). Теперь USD-лимит пропущен.
    expect(result.totalLimit).toBe(10000);
    expect(result.skippedWithoutRate).toBe(1);
    expect(result.currency).toBe("RUB");
    // С курсом лимит складывается по курсу, счётчик пуст.
    const withRate = freeToSpend(
      input({
        budgets: [budget("cat-rub", 10000), usdBudget],
        rates: [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "manual" }],
      }),
    );
    expect(withRate.totalLimit).toBe(10000 + 5000 * 90);
    expect(withRate.skippedWithoutRate).toBe(0);
  });

  it("fallback: remainingPlanned фильтруется по ScopeFilter (чужой личный автоплатёж)", () => {
    const foreignAcc = account({
      id: "acc-foreign-r", type: "debit", initialBalanceMinor: 0,
      visibility: "personal", ownerMemberId: "member-2",
    });
    const accounts = [ACC.cash(), foreignAcc];
    const balances = new Map([["acc-cash", 25000], ["acc-foreign-r", 0]]);
    const foreignRule = rule({
      id: "r-foreign", amountMinor: 7000, startDate: "2026-01-28", dayOfMonth: 28,
      accountId: "acc-foreign-r",
    });
    // mine_only: чужой личный автоплатёж НЕ вычитается из «моего» остатка.
    const mine = freeToSpend(input({ accounts, balances, rules: [foreignRule], scope: "mine_only" as ScopeFilter }));
    expect(mine.mode).toBe("liquid");
    expect(mine.totalLimit).toBe(25000);
    expect(mine.remainingPlanned).toBe(0);
    expect(mine.freeToSpend).toBe(25000);
    // all_family: автоплатёж виден и вычитается.
    const family = freeToSpend(input({ accounts, balances, rules: [foreignRule], scope: "all_family" as ScopeFilter }));
    expect(family.remainingPlanned).toBe(7000);
    expect(family.freeToSpend).toBe(18000);
    // Правило на СВОЁМ личном счёте при mine_only остаётся в прогнозе.
    const ownRule = rule({ id: "r-own", amountMinor: 2000, startDate: "2026-01-28", dayOfMonth: 28, accountId: "acc-cash" });
    const own = freeToSpend(input({ accounts, balances, rules: [ownRule], scope: "mine_only" as ScopeFilter }));
    expect(own.remainingPlanned).toBe(2000);
  });
});
