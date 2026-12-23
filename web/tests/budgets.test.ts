/** T1.5 DoD: расчётный период от зарплаты, статусы 80/100%, rollover, мультивалютность, комиссии в __total__. */
import { describe, expect, it } from "vitest";
import {
  budgetTier,
  effectiveLimit,
  getBudgetPeriod,
  isPeriodLocked,
  periodFromMonthKey,
  spentForBudget,
  TOTAL_BUDGET_CATEGORY_ID,
} from "@/domain/budgets";

const tx = (p: {
  id?: string;
  type?: "income" | "expense" | "transfer";
  amountMinor: number;
  currency?: string;
  baseCurrencyCode?: string;
  exchangeRateToBase?: number;
  feeMinor?: number;
  deletedAt?: string | null;
  categoryId?: string | null;
  debtId?: string | null;
}) => ({
  id: p.id ?? "tx",
  type: p.type ?? "expense",
  amountMinor: p.amountMinor,
  currency: p.currency ?? "RUB",
  baseCurrencyCode: p.baseCurrencyCode ?? "RUB",
  exchangeRateToBase: p.exchangeRateToBase ?? 1,
  feeMinor: p.feeMinor ?? 0,
  deletedAt: p.deletedAt ?? null,
  categoryId: p.categoryId === undefined ? "cat-1" : p.categoryId,
  debtId: p.debtId ?? null,
});

describe("getBudgetPeriod (T1.5.1)", () => {
  it("startDay=10: 2026-12-05 → период 2026-11-10 .. 2026-12-09 (monthKey 2026-11)", () => {
    expect(getBudgetPeriod("2026-12-05", 10)).toEqual({
      monthKey: "2026-11",
      from: "2026-11-10",
      to: "2026-12-09",
    });
  });

  it("startDay=10: 2026-12-10 (сам день старта) — уже новый период", () => {
    expect(getBudgetPeriod("2026-12-10", 10)).toEqual({
      monthKey: "2026-12",
      from: "2026-12-10",
      to: "2027-01-09",
    });
  });

  it("startDay=1 — календарный месяц", () => {
    expect(getBudgetPeriod("2026-12-20", 1)).toEqual({
      monthKey: "2026-12",
      from: "2026-12-01",
      to: "2026-12-31",
    });
  });

  it("startDay=28: февраль невисокосный", () => {
    expect(getBudgetPeriod("2027-03-05", 28)).toEqual({
      monthKey: "2027-02",
      from: "2027-02-28",
      to: "2027-03-27",
    });
  });

  it("periodFromMonthKey согласован с getBudgetPeriod", () => {
    expect(periodFromMonthKey("2026-11", 10)).toEqual({ monthKey: "2026-11", from: "2026-11-10", to: "2026-12-09" });
    expect(periodFromMonthKey("2026-12", 1)).toEqual({ monthKey: "2026-12", from: "2026-12-01", to: "2026-12-31" });
  });
});

describe("spentForBudget (T1.5.3)", () => {
  const budget = { categoryId: "cat-1", currency: "RUB" };

  it("расход в валюте бюджета через exchangeRateToBase", () => {
    const txs = [
      tx({ id: "a", amountMinor: 50000 }),
      tx({ id: "b", amountMinor: 10000, currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90 }),
    ];
    expect(spentForBudget(txs, budget).spent).toBe(50000 + 900000);
  });

  it("transfer исключён; tombstone исключён; доход исключён", () => {
    const txs = [
      tx({ id: "a", type: "transfer", amountMinor: 100000, feeMinor: 500 }),
      tx({ id: "b", amountMinor: 20000, deletedAt: "2026-12-20T00:00:00.000Z" }),
      tx({ id: "c", type: "income", amountMinor: 30000 }),
    ];
    expect(spentForBudget(txs, budget).spent).toBe(0);
  });

  it("__total__: учитывает комиссии переводов", () => {
    const txs = [
      tx({ id: "a", amountMinor: 10000 }),
      tx({ id: "b", type: "transfer", amountMinor: 100000, feeMinor: 5000 }),
    ];
    expect(spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }).spent).toBe(15000);
  });

  it("валюта бюджета ≠ baseCurrencyCode: конвертация по курсу", () => {
    const rates = [{ fromCurrency: "RUB", toCurrency: "USD", rate: 1 / 90, source: "auto" as const }];
    const txs = [tx({ id: "a", amountMinor: 90000 })]; // 900 ₽ при base RUB
    const res = spentForBudget(txs, { categoryId: "cat-1", currency: "USD" }, rates);
    expect(res.spent).toBe(1000); // $10.00
  });

  it("нет курса — операция пропускается (skipped), без смешения валют", () => {
    // v2.1.2 (P1): операция в валюте БЮДЖЕТА больше не попадает в skipped
    // (даже с устаревшим baseCurrencyCode) — здесь KZT ≠ RUB и курса нет.
    const txs = [tx({ id: "a", amountMinor: 90000, currency: "KZT", baseCurrencyCode: "KZT" })];
    const res = spentForBudget(txs, { categoryId: "cat-1", currency: "RUB" }, []);
    expect(res.spent).toBe(0);
    expect(res.skipped).toBe(1);
  });
});

describe("spentForBudget: фильтр по категории (v1.5.1 P0)", () => {
  it("категориальный бюджет считает только СВОИ операции (смешанный набор)", () => {
    const txs = [
      tx({ id: "a", amountMinor: 50000 }), // cat-1
      tx({ id: "b", amountMinor: 70000, categoryId: "cat-2" }), // другая категория
      tx({ id: "c", amountMinor: 30000, categoryId: null }), // без категории
      tx({ id: "d", amountMinor: 90000, categoryId: "cat-2", deletedAt: "2026-12-01T00:00:00.000Z" }),
    ];
    expect(spentForBudget(txs, { categoryId: "cat-1", currency: "RUB" }).spent).toBe(50000);
    expect(spentForBudget(txs, { categoryId: "cat-2", currency: "RUB" }).spent).toBe(70000);
    // Общий бюджет __total__ — все расходы периода (tombstone исключён).
    expect(spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }).spent).toBe(150000);
  });

  it("manual курс приоритетнее auto (rateFor, v1.5.1)", () => {
    const rates = [
      { fromCurrency: "RUB", toCurrency: "USD", rate: 1 / 90, source: "auto" as const },
      { fromCurrency: "RUB", toCurrency: "USD", rate: 1 / 100, source: "manual" as const },
    ];
    const txs = [tx({ id: "a", amountMinor: 100000 })]; // 1000 ₽ base RUB
    const res = spentForBudget(txs, { categoryId: "cat-1", currency: "USD" }, rates);
    expect(res.spent).toBe(1000); // 1000 ₽ / 100 (manual), а не /90
  });

  it("__total__: комиссия перевода без курса учитывается в skipped (v1.5.1)", () => {
    // v2.1.2 (P1): комиссия в валюте бюджета учитывается напрямую (см.
    // P1-05) — для skipped берём перевод в чужой валюте без курса.
    const txs = [tx({ id: "a", type: "transfer", amountMinor: 100000, feeMinor: 500, currency: "KZT", baseCurrencyCode: "KZT" })];
    const res = spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }, []);
    expect(res.spent).toBe(0);
    expect(res.skipped).toBe(1);
  });

  // v2.1.0 (A6): долги/возвраты (debtId != null) — вне обычных расходов,
  // единое правило с overview.ts:204 и analytics.ts.
  it("A6: платёж по долгу не попадает в категориальный бюджет и __total__", () => {
    const debtTx = tx({ id: "d", amountMinor: 60000, debtId: "debt-1" });
    const txs = [tx({ id: "a", amountMinor: 20000 }), debtTx];
    expect(spentForBudget(txs, { categoryId: "cat-1", currency: "RUB" }).spent).toBe(20000);
    expect(spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }).spent).toBe(20000);
  });

  it("A6: комиссия долгового перевода не попадает в __total__", () => {
    const txs = [tx({ id: "a", amountMinor: 10000 }), tx({ id: "d", type: "transfer", amountMinor: 100000, feeMinor: 5000, debtId: "debt-1" })];
    expect(spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }).spent).toBe(10000);
  });
});

describe("budgetTier (T1.5.4)", () => {
  it("пороги 80/100%", () => {
    expect(budgetTier(79, 100).tier).toBe("ok");
    expect(budgetTier(80, 100).tier).toBe("warn");
    expect(budgetTier(99, 100).tier).toBe("warn");
    expect(budgetTier(100, 100).tier).toBe("over");
    expect(budgetTier(120, 100)).toMatchObject({ tier: "over", overspend: 20, remaining: -20 });
  });
});

describe("rollover (T1.5.5)", () => {
  it("остаток прошлого периода добавляется к лимиту", () => {
    expect(effectiveLimit({ amountMinor: 10000, rolloverEnabled: true }, { limit: 8000, spent: 6000 })).toBe(12000);
  });
  it("перерасход прошлого периода уменьшает лимит", () => {
    expect(effectiveLimit({ amountMinor: 10000, rolloverEnabled: true }, { limit: 8000, spent: 9500 })).toBe(8500);
  });
  it("rollover выключен (по умолчанию) — лимит без изменений", () => {
    expect(effectiveLimit({ amountMinor: 10000, rolloverEnabled: false }, { limit: 8000, spent: 6000 })).toBe(10000);
    expect(effectiveLimit({ amountMinor: 10000, rolloverEnabled: true })).toBe(10000);
  });
});

describe("isPeriodLocked (T1.5.2)", () => {
  it("прошлые периоды закрыты, текущий и будущие — открыты", () => {
    expect(isPeriodLocked("2026-10", "2026-11")).toBe(true);
    expect(isPeriodLocked("2026-11", "2026-11")).toBe(false);
    expect(isPeriodLocked("2026-12", "2026-11")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// v2.1.2 (P1-05): смена базовой валюты — операции/комиссии в валюте бюджета
// не искажаются и не уходят в skipped
// ---------------------------------------------------------------------------

describe("v2.1.2 (P1-05) — spentForBudget после смены базовой валюты", () => {
  it("операция уже в валюте бюджета (устаревший baseCurrencyCode) — без искажения", () => {
    // База была USD, затем сменилась на RUB; бюджет в RUB. Операция 10 000 RUB
    // с устаревшим снимком курса. Раньше: 1000000 × 0.011 × 90 = 990 000 (искажение).
    const txs = [tx({ id: "a", amountMinor: 1000000, currency: "RUB", baseCurrencyCode: "USD", exchangeRateToBase: 0.011 })];
    const rates = [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "manual" as const }];
    const res = spentForBudget(txs, { categoryId: "cat-1", currency: "RUB" }, rates);
    expect(res.spent).toBe(1000000);
    expect(res.skipped).toBe(0);
  });

  it("операция в валюте бюджета без курса base→budget — не skipped", () => {
    const txs = [tx({ id: "a", amountMinor: 500000, currency: "RUB", baseCurrencyCode: "USD", exchangeRateToBase: 0.011 })];
    const res = spentForBudget(txs, { categoryId: "cat-1", currency: "RUB" }, []);
    expect(res.spent).toBe(500000);
    expect(res.skipped).toBe(0);
  });

  it("__total__: комиссия перевода в валюте бюджета — напрямую, без старого курса", () => {
    // Раньше: 30000 × 0.011 × 90 = 29 700 вместо 30 000 (300 ₽ комиссии).
    const txs = [tx({ id: "f", type: "transfer", amountMinor: 100000, feeMinor: 30000, currency: "RUB", baseCurrencyCode: "USD", exchangeRateToBase: 0.011 })];
    const rates = [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "manual" as const }];
    const res = spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }, rates);
    expect(res.spent).toBe(30000);
    expect(res.skipped).toBe(0);
  });

  it("комиссия в чужой валюте по-прежнему конвертируется по курсу (ветка сохранена)", () => {
    const txs = [tx({ id: "f", type: "transfer", amountMinor: 1000, feeMinor: 100, currency: "USD", baseCurrencyCode: "USD", exchangeRateToBase: 1 })];
    const rates = [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "manual" as const }];
    const res = spentForBudget(txs, { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: "RUB" }, rates);
    expect(res.spent).toBe(9000);
    expect(res.skipped).toBe(0);
  });
});
