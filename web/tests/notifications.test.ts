/**
 * v2.0.0 (T4.2): локальные уведомления — пороги бюджета 80%/100% (дедуп по
 * ключу monthKey:categoryId:порог, hideAmounts без сумм) и ReminderState
 * (горизонт 30 дней, без tombstones/паузы, hideAmounts → «•••»).
 */
import { describe, expect, it } from "vitest";
import {
  buildReminderState,
  computeBudgetAlerts,
  type AlertTxLike,
} from "@/domain/notifications";
import { Budget, RecurringRule } from "@/db/schema";

const meta = {
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
  deviceId: "dev-1",
  authorId: "member-1",
};

function budget(partial: Partial<Budget>): Budget {
  return {
    id: partial.id ?? "b1",
    categoryId: partial.categoryId ?? "cat-1",
    amountMinor: partial.amountMinor ?? 100000,
    currency: partial.currency ?? "RUB",
    periodStartDay: partial.periodStartDay ?? 1,
    monthKey: partial.monthKey ?? "2026-12",
    rolloverEnabled: false,
    isLocked: false,
    ...meta,
    ...partial,
  } as Budget;
}

function tx(partial: Partial<AlertTxLike>): AlertTxLike {
  return {
    id: partial.id ?? "t1",
    // B1 (v2.0.1): дата по умолчанию — внутри периода 2026-12-01..31.
    date: partial.date ?? "2026-12-15",
    type: partial.type ?? "expense",
    amountMinor: partial.amountMinor ?? 1000,
    currency: partial.currency ?? "RUB",
    baseCurrencyCode: partial.baseCurrencyCode ?? "RUB",
    exchangeRateToBase: partial.exchangeRateToBase ?? 1,
    feeMinor: partial.feeMinor ?? 0,
    categoryId: partial.categoryId ?? "cat-1",
    deletedAt: null,
    // v2.1.0 (A6): долги/возвраты исключаются из порогов.
    debtId: null,
    ...partial,
  };
}

const fmt = (minor: number, currency: string): string => `${minor / 100} ${currency}`;

describe("T4.2 — пороги бюджета 80% / 100%", () => {
  it("80% → предупреждение один раз (дедуп по ключу)", () => {
    const b = budget({ amountMinor: 100000 });
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ amountMinor: 85000 })],
      rates: [],
      hideAmounts: false,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(1);
    expect(alerts[0].key).toBe("2026-12:cat-1:80");
    expect(alerts[0].body).toContain("85%");
  });

  it("100% → порог :100, отдельный от :80", () => {
    const b = budget({ amountMinor: 100000 });
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ amountMinor: 105000 })],
      rates: [],
      hideAmounts: false,
      firedKeys: ["2026-12:cat-1:80"], // 80% уже приходило
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(1);
    expect(alerts[0].key).toBe("2026-12:cat-1:100");
  });

  it("уже отправленные ключи не дублируются (по 1 разу на порог)", () => {
    const b = budget({ amountMinor: 100000 });
    const fired = ["2026-12:cat-1:80", "2026-12:cat-1:100"];
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ amountMinor: 105000 })],
      rates: [],
      hideAmounts: false,
      firedKeys: fired,
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(0);
  });

  it("hideAmounts: в тексте нет сумм и знака валюты — только проценты", () => {
    const b = budget({ amountMinor: 100000 });
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ amountMinor: 90000 })],
      rates: [],
      hideAmounts: true,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(1);
    expect(alerts[0].body).toContain("90%");
    expect(alerts[0].body).not.toContain("RUB");
    expect(alerts[0].body).not.toContain("1000");
    expect(alerts[0].body).not.toContain("100000");
  });

  it("tombstones не считаются; категориальный бюджет — только своя категория", () => {
    const b = budget({ amountMinor: 100000 });
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [
        tx({ amountMinor: 90000, deletedAt: "2026-12-21T00:00:00.000Z" }), // удалена — не считается
        tx({ amountMinor: 50000, categoryId: "cat-other" }), // чужая категория
        tx({ type: "transfer", amountMinor: 99000, categoryId: null, feeMinor: 500 }), // перевод — не расход
      ],
      rates: [],
      hideAmounts: false,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(0); // 0% — порогов нет
  });

  it("__total__: комиссии переводов входят в расход (порог 80%)", () => {
    const b = budget({ categoryId: "__total__", amountMinor: 100000 });
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      // B1 (v2.0.1): границы периода передаются явно (включительно с обоих концов).
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [
        tx({ amountMinor: 79000, categoryId: null }),
        tx({ type: "transfer", amountMinor: 10000, categoryId: null, feeMinor: 1500 }),
      ],
      rates: [],
      hideAmounts: false,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Общий бюджет",
    });
    // 79000 + 1500 (комиссия) = 80500 → 80%
    expect(alerts.length).toBe(1);
    expect(alerts[0].key).toBe("2026-12:__total__:80");
  });

  it("B1 (v2.0.1): трата прошлого месяца НЕ учитывается в порогах периода", () => {
    const b = budget({ amountMinor: 100000 });
    // 85% лимита, но датой в ПРОШЛОМ месяце — пороги не должны сработать.
    const alerts = computeBudgetAlerts({
      monthKey: "2026-12",
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ id: "t-old", date: "2026-11-25", amountMinor: 85000 })],
      rates: [],
      hideAmounts: false,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(alerts.length).toBe(0);
    // Та же трата датой в текущем периоде — 80% срабатывает.
    const inPeriod = computeBudgetAlerts({
      monthKey: "2026-12",
      period: { from: "2026-12-01", to: "2026-12-31" },
      budgets: [b],
      txs: [tx({ id: "t-new", date: "2026-12-05", amountMinor: 85000 })],
      rates: [],
      hideAmounts: false,
      firedKeys: [],
      formatMoney: fmt,
      categoryLabel: () => "Продукты",
    });
    expect(inPeriod.length).toBe(1);
    expect(inPeriod[0].key).toBe("2026-12:cat-1:80");
  });
});

describe("T4.2 — ReminderState (нативный WorkManager)", () => {
  function rule(partial: Partial<RecurringRule>): RecurringRule {
    return {
      id: partial.id ?? "r1",
      type: "expense",
      amountMinor: 5000,
      currency: "RUB",
      accountId: "acc-1",
      toAccountId: null,
      categoryId: null,
      description: "Подписка",
      tagIds: [],
      frequency: "monthly",
      interval: 1,
      daysOfWeek: null,
      dayOfMonth: 25,
      startDate: "2026-12-25",
      endDate: null,
      lastAppliedDate: null,
      skippedDates: [],
      isPaused: false,
      ...meta,
      ...partial,
    } as RecurringRule;
  }

  const local = {
    reminderConfig: {
      recurringEnabled: true,
      recurringTime: "10:00",
      budgetAlertsEnabled: true,
      eveningEnabled: true,
      eveningTime: "21:00",
    },
    hideAmounts: false,
  };

  it("горизонт 30 дней: платёж 25 декабря попадает, 1 марта — нет", () => {
    const state = buildReminderState({
      local,
      rules: [rule({ id: "r-in", dayOfMonth: 25 }), rule({ id: "r-out", dayOfMonth: 25, startDate: "2027-03-25" })],
      lastTransactionDate: "2026-12-23",
      today: "2026-12-23",
      formatMoney: fmt,
    });
    expect(state.upcomingRecurring.some((u) => u.ruleId === "r-in")).toBe(true);
    expect(state.upcomingRecurring.some((u) => u.ruleId === "r-out")).toBe(false);
    expect(state.eveningEnabled).toBe(true);
    expect(state.eveningTime).toBe("21:00");
    expect(state.recurringEnabled).toBe(true);
    expect(state.recurringTime).toBe("10:00");
    expect(state.lastTransactionDate).toBe("2026-12-23");
    expect(state.hideAmounts).toBe(false);
  });

  it("tombstones и паузированные правила НЕ попадают в upcomingRecurring", () => {
    const state = buildReminderState({
      local,
      rules: [
        rule({ id: "r-del", deletedAt: "2026-12-22T00:00:00.000Z" }),
        rule({ id: "r-pause", isPaused: true }),
        rule({ id: "r-ok" }),
      ],
      lastTransactionDate: null,
      today: "2026-12-23",
      formatMoney: fmt,
    });
    const ids = state.upcomingRecurring.map((u) => u.ruleId);
    expect(ids).toContain("r-ok");
    expect(ids).not.toContain("r-del");
    expect(ids).not.toContain("r-pause");
  });

  it("hideAmounts → суммы маскируются «•••»", () => {
    const state = buildReminderState({
      local: { reminderConfig: local.reminderConfig, hideAmounts: true },
      rules: [rule({})],
      lastTransactionDate: null,
      today: "2026-12-23",
      formatMoney: fmt,
    });
    expect(state.hideAmounts).toBe(true);
    for (const u of state.upcomingRecurring) {
      expect(u.amountFormatted).toBe("•••");
    }
  });
});
