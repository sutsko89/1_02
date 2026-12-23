/**
 * v2.0.0 (T4.3): WidgetState для Android-виджета «Свободно сегодня».
 *  - scheduledUntilPeriodEnd: только expense-срабатывания до конца периода,
 *    без «воскрешения» удалённых автоплатежей (allTransactionIds с tombstones);
 *  - hideAmounts и метка режима передаются нативно (суточный пересчёт —
 *    WidgetMath на стороне Android, JVM-тесты там);
 *  - истёкший период и символ валюты.
 */
import { describe, expect, it } from "vitest";
import { buildWidgetState, currencySymbolOf, widgetSourceLabel, type BuildWidgetStateInput } from "@/domain/widget";
import { getBudgetPeriod } from "@/domain/budgets";
import { RecurringRule } from "@/db/schema";

const meta = {
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
  deviceId: "dev-1",
  authorId: "member-1",
};

function rule(partial: Partial<RecurringRule>): RecurringRule {
  return {
    id: partial.id ?? "r1",
    type: partial.type ?? "expense",
    amountMinor: partial.amountMinor ?? 5000,
    currency: partial.currency ?? "RUB",
    accountId: "acc-1",
    toAccountId: null,
    categoryId: null,
    description: "Аренда",
    tagIds: [],
    frequency: partial.frequency ?? "monthly",
    interval: partial.interval ?? 1,
    daysOfWeek: null,
    dayOfMonth: partial.dayOfMonth ?? 25,
    startDate: partial.startDate ?? "2026-12-25",
    endDate: null,
    lastAppliedDate: partial.lastAppliedDate ?? null,
    skippedDates: [],
    isPaused: false,
    ...meta,
    ...partial,
  } as RecurringRule;
}

function input(partial: Partial<BuildWidgetStateInput>): BuildWidgetStateInput {
  const today = partial.today ?? "2026-12-23";
  return {
    today,
    period: partial.period ?? getBudgetPeriod(today, 1),
    freeToSpend: partial.freeToSpend ?? {
      mode: "budget",
      currency: "RUB",
      totalLimit: 60000,
      spentSoFar: 20000,
      remainingPlanned: 5000,
      freeToSpend: 35000,
      safePerDay: 3000,
      daysLeft: 9,
      period: getBudgetPeriod(today, 1),
      label: "по бюджету до 31 дек (9 дн.)",
      skippedWithoutRate: 0,
    } as BuildWidgetStateInput["freeToSpend"],
    hideAmounts: partial.hideAmounts ?? false,
    rules: partial.rules ?? [rule({})],
    allTransactionIds: partial.allTransactionIds ?? new Set<string>(),
    rates: partial.rates ?? [],
    baseCurrency: partial.baseCurrency ?? "RUB",
  };
}

describe("T4.3 — buildWidgetState", () => {
  it("запланированные expense до конца периода попадают в scheduled", () => {
    const state = buildWidgetState(input({}));
    // Правило 25 декабря — до 31 декабря включительно.
    expect(state.scheduled.length).toBe(1);
    expect(state.scheduled[0].date).toBe("2026-12-25");
    expect(state.scheduled[0].amountMinor).toBe(5000);
    expect(state.scheduledUntilPeriodEnd).toBe(5000);
    expect(state.freeToSpendMinor).toBe(35000);
    expect(state.periodEndDate).toBe("2026-12-31");
    expect(state.snapshotDate).toBe("2026-12-23");
    expect(state.daysLeft).toBe(9);
    // B2 (v2.0.1): короткая метка — «≈X/день» и дата обновления не обрезаются в maxLines="1".
    expect(state.sourceLabel).toBe("по бюджету");
    expect(state.currencySymbol).toBe("₽");
  });

  it("B2 (v2.0.1): sourceLabel сокращается до источника (по бюджету / по картам)", () => {
    expect(widgetSourceLabel("по бюджету до 31 дек (12 дн.)")).toBe("по бюджету");
    expect(widgetSourceLabel("по картам и наличным до 31 дек (12 дн.)")).toBe("по картам");
    expect(widgetSourceLabel("")).toBe("");
    const state = buildWidgetState(
      input({ freeToSpend: { ...input({}).freeToSpend, label: "по картам и наличным до 31 дек (9 дн.)" } as BuildWidgetStateInput["freeToSpend"] }),
    );
    expect(state.sourceLabel).toBe("по картам");
  });

  it("применённый автоплатёж (id в allTransactionIds, включая tombstones) не «воскресает»", () => {
    const state = buildWidgetState(
      input({ allTransactionIds: new Set([`rec:r1:2026-12-25`]) }),
    );
    expect(state.scheduled.length).toBe(0);
    expect(state.scheduledUntilPeriodEnd).toBe(0);
  });

  it("income-правила в scheduled не попадают", () => {
    const state = buildWidgetState(
      input({ rules: [rule({ id: "r-salary", type: "income", dayOfMonth: 28 })] }),
    );
    expect(state.scheduled.length).toBe(0);
  });

  it("hideAmounts передаётся нативно", () => {
    const state = buildWidgetState(input({ hideAmounts: true }));
    expect(state.hideAmounts).toBe(true);
  });

  it("истёкший период: periodEndDate в прошлом — нативный пересчёт покажет «новый период»", () => {
    const today = "2027-01-05";
    const state = buildWidgetState(input({ today }));
    expect(state.periodEndDate).toBe("2027-01-31");
    expect(state.periodEndDate < today).toBe(false); // период с startDay=1 — январь
    // А для startDay=10: 5 января входит в период 10 дек → 9 янв, конец 9 янв.
    const expired = buildWidgetState(
      input({ today, period: getBudgetPeriod(today, 10) }),
    );
    expect(expired.periodEndDate).toBe("2027-01-09");
    expect(today > expired.periodEndDate).toBe(false);
  });

  it("символы валют", () => {
    expect(currencySymbolOf("RUB")).toBe("₽");
    expect(currencySymbolOf("USD")).toBe("$");
    expect(currencySymbolOf("EUR")).toBe("€");
    expect(currencySymbolOf("XYZ")).toBe("XYZ");
  });
});
