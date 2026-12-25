/**
 * T3.3 DoD: периоды и фильтры аналитики; инвариант donut (сумма сегментов
 * СТРОГО равна расходу периода, включая «Комиссии переводов», без
 * transfer/debt/deletedAt); сравнение с предыдущим периодом; помесячные
 * столбцы с линией чистого остатка; топ-5 трат и разрез по тегам;
 * drill-down фильтры (список категорий сегмента → фильтр «Операций»).
 */
import { describe, expect, it } from "vitest";
import {
  analyticsRange,
  analyticsTotals,
  compareWithPrevious,
  dayGroups,
  expenseSegments,
  monthlyBars,
  spendByTags,
  topSpends,
  type AnalyticsTx,
} from "@/domain/analytics";
import { TRANSFER_FEE_CATEGORY_ID } from "@/domain/balance";

const baseMeta = {
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
  deviceId: "dev-1",
  authorId: "member-1",
};

interface TxSpec {
  id: string;
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  date: string;
  categoryId?: string | null;
  feeMinor?: number;
  deletedAt?: string | null;
  debtId?: string | null;
  currency?: string;
  baseCurrencyCode?: string;
  exchangeRateToBase?: number;
  tagIds?: string[];
  accountId?: string;
  toAccountId?: string | null;
}

const tx = (s: TxSpec) =>
  ({
    ...baseMeta,
    id: s.id,
    type: s.type,
    amountMinor: s.amountMinor,
    currency: s.currency ?? "RUB",
    baseCurrencyCode: s.baseCurrencyCode ?? "RUB",
    exchangeRateToBase: s.exchangeRateToBase ?? 1,
    accountId: s.accountId ?? "a",
    toAccountId: s.toAccountId ?? null,
    toAmountMinor: null,
    feeMinor: s.feeMinor ?? 0,
    categoryId: s.categoryId === undefined ? "cat-1" : s.categoryId,
    date: s.date,
    description: "",
    tagIds: s.tagIds ?? [],
    recurringRuleId: null,
    debtId: s.debtId ?? null,
    debtAction: null,
    importBatchId: null,
    createdAt: "2026-12-20T09:00:00.000Z",
    receiptId: null,
    deletedAt: s.deletedAt ?? null,
  }) as unknown as AnalyticsTx;

const CAT_LABELS = new Map([
  ["cat-1", "Продукты"],
  ["cat-2", "Транспорт"],
  ["cat-3", "Квартира"],
]);

const T = "2026-12-20";

describe("analyticsRange (T3.3.1)", () => {
  it("неделя: последние 7 дней с корректным предыдущим периодом", () => {
    const r = analyticsRange("week", T, 1);
    expect(r.from).toBe("2026-12-14");
    expect(r.to).toBe("2026-12-20");
    expect(r.prevFrom).toBe("2026-12-07");
    expect(r.prevTo).toBe("2026-12-13");
  });

  it("расчётный месяц: границы периода от зарплаты + предыдущий расчётный период", () => {
    const r = analyticsRange("budgetMonth", "2026-12-05", 10);
    expect(r.from).toBe("2026-11-10");
    expect(r.to).toBe("2026-12-09");
    expect(r.prevFrom).toBe("2026-10-10");
    expect(r.prevTo).toBe("2026-11-09");
    expect(r.period?.monthKey).toBe("2026-11");
  });

  it("квартал и год", () => {
    const q = analyticsRange("quarter", T, 1);
    expect(q.from).toBe("2026-10-01");
    expect(q.to).toBe(T);
    const y = analyticsRange("year", T, 1);
    expect(y.from).toBe("2026-01-01");
  });

  it("произвольный: предыдущий период той же длины", () => {
    const r = analyticsRange("custom", T, 1, { from: "2026-12-01", to: "2026-12-10" });
    expect(r.prevTo).toBe("2026-11-30");
    expect(r.prevFrom).toBe("2026-11-21");
  });
});

describe("инвариант donut (T3.3.6)", () => {
  const txs = [
    tx({ id: "1", type: "expense", amountMinor: 40000, date: "2026-12-03", categoryId: "cat-1" }),
    tx({ id: "2", type: "expense", amountMinor: 15000, date: "2026-12-04", categoryId: "cat-2" }),
    tx({ id: "3", type: "expense", amountMinor: 9999, date: "2026-12-05", categoryId: null }), // без категории
    tx({ id: "4", type: "expense", amountMinor: 5000, date: "2026-12-06", deletedAt: "2026-12-07T00:00:00Z" }),
    tx({ id: "5", type: "expense", amountMinor: 7000, date: "2026-12-07", debtId: "d1" }), // долг — вне donut
    tx({ id: "6", type: "transfer", amountMinor: 30000, date: "2026-12-08", feeMinor: 300, categoryId: null, toAccountId: "b" }), // только комиссия
    tx({ id: "7", type: "income", amountMinor: 80000, date: "2026-12-01" }),
  ];

  it("сумма сегментов === расходу (обычные расходы + комиссии), долги и переводы исключены", () => {
    const { segments, total, skipped } = expenseSegments(txs, "RUB", [], CAT_LABELS);
    expect(skipped).toBe(0);
    const sum = segments.reduce((acc, s) => acc + s.amountMinor, 0);
    expect(sum).toBe(total);
    expect(total).toBe(40000 + 15000 + 9999 + 300); // + комиссия перевода
    const totals = analyticsTotals(txs, "RUB", []);
    expect(totals.expenseTotal).toBe(total); // инвариант с totals
    expect(totals.debtOutflow).toBe(7000);
    expect(totals.income).toBe(80000);
    const feeSegment = segments.find((s) => s.key === TRANSFER_FEE_CATEGORY_ID);
    expect(feeSegment).toMatchObject({ amountMinor: 300, isSystem: true });
  });

  it("комиссии переводов в donut только при feeMinor > 0", () => {
    const noFees = expenseSegments(
      [tx({ id: "1", type: "transfer", amountMinor: 10000, date: "2026-12-01", toAccountId: "b" })],
      "RUB",
      [],
    );
    expect(noFees.segments).toHaveLength(0);
    expect(noFees.total).toBe(0);
  });

  it("операции без курса пропускаются И в total, И в сегментах (инвариант сохраняется)", () => {
    const usd = tx({ id: "u1", type: "expense", amountMinor: 10000, date: "2026-12-01", currency: "USD", baseCurrencyCode: "USD" });
    const withRate = expenseSegments([usd], "RUB", [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "auto" }]);
    expect(withRate.total).toBe(900000);
    expect(withRate.skipped).toBe(0);
    const noRate = expenseSegments([usd], "RUB", []);
    expect(noRate.total).toBe(0);
    expect(noRate.skipped).toBe(1);
    const totals = analyticsTotals([usd], "RUB", []);
    expect(totals.expenseTotal).toBe(0);
    expect(totals.skippedWithoutRate).toBe(1);
  });

  it("исторические операции с другой базовой валютой пересчитываются по текущему курсу (T3.6.3)", () => {
    const old = tx({ id: "o1", type: "expense", amountMinor: 10000, date: "2025-06-01", currency: "USD", baseCurrencyCode: "USD", exchangeRateToBase: 80 });
    // currentBase = RUB, tx.baseCurrencyCode = USD → курс USD→RUB на СЕЙЧАС
    const r = expenseSegments([old], "RUB", [{ fromCurrency: "USD", toCurrency: "RUB", rate: 100, source: "manual" }]);
    expect(r.total).toBe(1000000);
  });
});

describe("сравнение с предыдущим периодом (T3.3.3)", () => {
  it("+X% / −Y% по категориям; новая категория — percent null", () => {
    const current = [
      tx({ id: "1", type: "expense", amountMinor: 20000, date: "2026-12-03", categoryId: "cat-1" }),
      tx({ id: "2", type: "expense", amountMinor: 5000, date: "2026-12-04", categoryId: "cat-2" }),
    ];
    const previous = [tx({ id: "3", type: "expense", amountMinor: 10000, date: "2026-11-03", categoryId: "cat-1" })];
    const rows = compareWithPrevious(current, previous, "RUB", [], CAT_LABELS);
    const food = rows.find((r) => r.key === "cat-1")!;
    expect(food.percent).toBeCloseTo(100, 5); // +100%
    const transport = rows.find((r) => r.key === "cat-2")!;
    expect(transport.previous).toBe(0);
    expect(transport.percent).toBeNull();
  });

  it("снижение расходов — отрицательный процент", () => {
    const rows = compareWithPrevious(
      [tx({ id: "1", type: "expense", amountMinor: 4000, date: "2026-12-03", categoryId: "cat-1" })],
      [tx({ id: "2", type: "expense", amountMinor: 8000, date: "2026-11-03", categoryId: "cat-1" })],
      "RUB",
      [],
      CAT_LABELS,
    );
    expect(rows[0].percent).toBeCloseTo(-50, 5);
  });
});

describe("помесячные столбцы + линия чистого остатка (T3.3.4)", () => {
  it("6 месяцев: доходы, расходы (с комиссиями) и net по месяцам", () => {
    const bars = monthlyBars(
      [
        tx({ id: "1", type: "income", amountMinor: 100000, date: "2026-11-05" }),
        tx({ id: "2", type: "expense", amountMinor: 40000, date: "2026-11-10" }),
        tx({ id: "3", type: "transfer", amountMinor: 10000, date: "2026-11-11", feeMinor: 100, toAccountId: "b" }),
        tx({ id: "4", type: "expense", amountMinor: 20000, date: "2026-10-10" }),
      ],
      6,
      T,
      "RUB",
      [],
      (key) => key,
    );
    expect(bars).toHaveLength(6);
    expect(bars[bars.length - 1].key).toBe("2026-12");
    const nov = bars.find((b) => b.key === "2026-11")!;
    expect(nov.income).toBe(100000);
    expect(nov.expense).toBe(40100); // расход + комиссия
    expect(nov.net).toBe(100000 - 40100);
    const dec = bars.find((b) => b.key === "2026-12")!;
    expect(dec.income).toBe(0);
    expect(dec.expense).toBe(0);
    expect(dec.net).toBe(0);
  });

  it("12 месяцев и мультивалютная конвертация", () => {
    const bars = monthlyBars(
      [tx({ id: "1", type: "expense", amountMinor: 1000, date: "2026-01-15", currency: "USD", baseCurrencyCode: "USD" })],
      12,
      T,
      "RUB",
      [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "auto" }],
      (key) => key,
    );
    expect(bars).toHaveLength(12);
    expect(bars[0].key).toBe("2026-01");
    expect(bars[0].expense).toBe(90000);
  });
});

describe("топ-5 трат и теги (T3.3.5)", () => {
  const txs = [
    tx({ id: "big1", type: "expense", amountMinor: 600000, date: "2026-12-01", categoryId: "cat-3", tagIds: ["t-home"] }),
    tx({ id: "big2", type: "expense", amountMinor: 250000, date: "2026-12-02", categoryId: "cat-1", tagIds: ["t-home", "t-food"] }),
    tx({ id: "big3", type: "expense", amountMinor: 120000, date: "2026-12-03", categoryId: "cat-2", tagIds: ["t-car"] }),
    tx({ id: "big4", type: "expense", amountMinor: 90000, date: "2026-12-04", categoryId: "cat-1" }),
    tx({ id: "big5", type: "expense", amountMinor: 80000, date: "2026-12-05", categoryId: "cat-1" }),
    tx({ id: "big6", type: "expense", amountMinor: 70000, date: "2026-12-06", categoryId: "cat-2" }),
    tx({ id: "debt", type: "expense", amountMinor: 9900000, date: "2026-12-07", debtId: "d1" }),
    tx({ id: "deleted", type: "expense", amountMinor: 9900000, date: "2026-12-08", deletedAt: "x" }),
  ];

  it("топ-5: только обычные расходы, по убыванию, долги/удалённые исключены", () => {
    const rows = topSpends(txs, "RUB", [], CAT_LABELS, 5);
    expect(rows.map((r) => r.txId)).toEqual(["big1", "big2", "big3", "big4", "big5"]);
    expect(rows[0].label).toBe("Квартира");
  });

  it("разрез по тегам: сумма по всем тегам операции", () => {
    const slices = spendByTags(txs, "RUB", [], new Map([["t-home", "Дом"], ["t-food", "Еда"], ["t-car", "Машина"]]));
    const home = slices.find((s) => s.tagId === "t-home")!;
    expect(home.amountMinor).toBe(600000 + 250000);
    const food = slices.find((s) => s.tagId === "t-food")!;
    expect(food.amountMinor).toBe(250000);
  });
});

describe("drill-down фильтры (T3.3.2)", () => {
  it("сегмент несёт ключ категории/системный fee — его можно превратить в фильтр операций", () => {
    const txs = [
      tx({ id: "1", type: "expense", amountMinor: 10000, date: "2026-12-03", categoryId: "cat-1" }),
      tx({ id: "2", type: "transfer", amountMinor: 5000, date: "2026-12-04", feeMinor: 250, toAccountId: "b" }),
    ];
    const { segments } = expenseSegments(txs, "RUB", [], CAT_LABELS);
    const cat = segments.find((s) => s.key === "cat-1")!;
    expect(cat.label).toBe("Продукты"); // tap → Операции { type: "expense", categoryId: "cat-1", dateFrom/dateTo }
    const fee = segments.find((s) => s.key === TRANSFER_FEE_CATEGORY_ID)!;
    expect(fee.isSystem).toBe(true); // tap → Операции { type: "transfer" } (комиссии живут на переводах)
  });
});

// ---------------------------------------------------------------------------
// v1.8.1 регрессия (P1.5): кросс-валютный пересчёт при смене базовой валюты
// ---------------------------------------------------------------------------
describe("v1.8.1: комиссии переводов при смене базовой валюты (P1.5)", () => {
  // База сменилась RUB→USD. Комиссия хранится в валюте счёта-источника.
  it("t.currency === currentBase → feeMinor КАК ЕСТЬ (без умножения на старый курс)", () => {
    const t: AnalyticsTx = tx({ id: "f1", type: "transfer", amountMinor: 1000, date: "2026-12-05", currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90, feeMinor: 100 });
    const totals = analyticsTotals([t], "USD", []);
    expect(totals.fees).toBe(100); // было 9000 (баг: 100 × 90)
    const seg = expenseSegments([t], "USD", []);
    expect(seg.segments.find((s) => s.key === TRANSFER_FEE_CATEGORY_ID)!.amountMinor).toBe(100);
    expect(seg.total).toBe(100);
  });

  it("t.baseCurrencyCode === currentBase → feeMinor × exchangeRateToBase (снимок)", () => {
    // Комиссия в RUB-счёте, база снова RUB: 1 USD = 90 RUB, fee 100 (USD minor) → 9000 RUB minor
    const t: AnalyticsTx = tx({ id: "f2", type: "transfer", amountMinor: 1000, date: "2026-12-05", currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90, feeMinor: 100 });
    const totals = analyticsTotals([t], "RUB", []);
    expect(totals.fees).toBe(9000);
  });

  it("иная пара → конвертация из baseCurrencyCode в currentBase по pickRate", () => {
    // Операция в EUR (снимок RUB, 1 EUR = 100 RUB), текущая база USD (1 RUB = 1/90 USD)
    const t: AnalyticsTx = tx({ id: "f3", type: "transfer", amountMinor: 1000, date: "2026-12-05", currency: "EUR", baseCurrencyCode: "RUB", exchangeRateToBase: 100, feeMinor: 100 });
    const rates = [{ fromCurrency: "RUB", toCurrency: "USD", rate: 1 / 90, source: "manual" as const }];
    const totals = analyticsTotals([t], "USD", rates);
    // fee в старой базе: 100 × 100 = 10000 RUB minor → × (1/90) ≈ 111 USD minor
    expect(totals.fees).toBe(Math.round(10000 / 90));
  });

  it("курса нет → пропуск (skipped), не подмена единицей", () => {
    const t: AnalyticsTx = tx({ id: "f4", type: "transfer", amountMinor: 1000, date: "2026-12-05", currency: "EUR", baseCurrencyCode: "RUB", exchangeRateToBase: 100, feeMinor: 100 });
    const totals = analyticsTotals([t], "USD", []);
    expect(totals.fees).toBe(0);
    expect(totals.skippedWithoutRate).toBe(1);
  });

  it("monthlyBars: комиссия пересчитывается независимо от txAmountInBase", () => {
    const t: AnalyticsTx = tx({ id: "f5", type: "transfer", amountMinor: 1000, date: "2026-12-05", currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90, feeMinor: 100 });
    const label = (k: string) => k;
    const barsOld = monthlyBars([t], 6, "2026-12-20", "USD", [], label);
    expect(barsOld.find((b) => b.key === "2026-12")!.expense).toBe(100); // было 9000 (баг)
    const barsRub = monthlyBars([t], 6, "2026-12-20", "RUB", [], label);
    expect(barsRub.find((b) => b.key === "2026-12")!.expense).toBe(9000);
  });
});

describe("v2.0.0 — monthlyBars: 3-валютный transfer с комиссией до раннего выхода", () => {
  it("fee учитывается, даже когда основная сумма без курса (amount === null)", () => {
    // Перевод в EUR (снимок базы USD, 1 EUR = 1 USD), текущая база RUB.
    // rates: только USD→RUB 90 — курса EUR→RUB НЕТ, поэтому txAmountInBase
    // возвращает null (основная сумма терялась вместе с комиссией до фикса).
    const t: AnalyticsTx = tx({
      id: "f6",
      type: "transfer",
      amountMinor: 500000,
      date: "2026-12-10",
      currency: "EUR",
      baseCurrencyCode: "USD",
      exchangeRateToBase: 1,
      feeMinor: 500, // 5 USD → 5 × 90 = 450 RUB minor? нет: fee в EUR → 500 × 1 = 500 USD minor → × 90 = 45000 RUB minor
    });
    const rates = [{ fromCurrency: "USD", toCurrency: "RUB", rate: 90, source: "manual" as const }];
    const label = (k: string) => k;
    const bars = monthlyBars([t], 6, "2026-12-23", "RUB", rates, label);
    expect(bars.find((b) => b.key === "2026-12")!.expense).toBe(45000);
    expect(bars.find((b) => b.key === "2026-12")!.net).toBe(-45000);
  });
});

describe("v2.1.2 (P3): addDays через Date.UTC и feeInBase без двойного округления", () => {
  it("P3-01: addDays (через analyticsRange custom) — границы месяца/года/високосного дня", () => {
    // Граница ГОДА: 2023-12-30..2024-01-02 (4 дня) → prevTo = 2023-12-29.
    const year = analyticsRange("custom", "2024-01-02", 1, { from: "2023-12-30", to: "2024-01-02" });
    expect(year.prevTo).toBe("2023-12-29");
    expect(year.prevFrom).toBe("2023-12-26");
    // Високосный ФЕВРАЛЬ: 2024-03-01..2024-03-04 (4 дня) → prevTo = 2024-02-29
    // (день существует только в високосный год; раньше DST-арифметика
    // локальной даты могла сдвигать календарный день).
    const leap = analyticsRange("custom", "2024-03-04", 1, { from: "2024-03-01", to: "2024-03-04" });
    expect(leap.prevTo).toBe("2024-02-29");
    expect(leap.prevFrom).toBe("2024-02-26");
    // Невисокосный февраль (2025) — та же арифметика без 29-го дня.
    const plain = analyticsRange("custom", "2025-03-04", 1, { from: "2025-03-01", to: "2025-03-04" });
    expect(plain.prevTo).toBe("2025-02-28");
    expect(plain.prevFrom).toBe("2025-02-25");
    // Граница МЕСЯЦА: 2024-03-31..2024-04-03 → prevTo = 2024-03-30.
    const month = analyticsRange("custom", "2024-04-03", 1, { from: "2024-03-31", to: "2024-04-03" });
    expect(month.prevTo).toBe("2024-03-30");
    expect(month.prevFrom).toBe("2024-03-27");
  });

  it("P3-02: feeInBase — ОДНО округление: 101×0.333×3 → 101 (двойное давало 102)", () => {
    const t = tx({
      id: "t-fee",
      type: "transfer",
      amountMinor: 1000000,
      currency: "USD",
      baseCurrencyCode: "EUR",
      exchangeRateToBase: 0.333,
      feeMinor: 101,
      date: "2026-12-20",
      categoryId: null,
    });
    const rates = [{ fromCurrency: "EUR", toCurrency: "RUB", rate: 3, source: "manual" as const }];
    // Раньше: round(101×0.333)=34 → 34×3=102; теперь: round(101×0.333×3)=101.
    const totals = analyticsTotals([t], "RUB", rates);
    expect(totals.fees).toBe(101);
    expect(totals.expenseTotal).toBe(101);
    // Инвариант donut: сегмент «Комиссии переводов» == expenseTotal.
    const seg = expenseSegments([t], "RUB", rates);
    expect(seg.total).toBe(101);
    expect(seg.segments.find((s) => s.key === TRANSFER_FEE_CATEGORY_ID)?.amountMinor).toBe(101);
  });

  it("P3-02: feeInBase — ветка baseCurrencyCode === currentBase округляет один раз (контроль)", () => {
    const t = tx({
      id: "t-fee-2",
      type: "transfer",
      amountMinor: 1000000,
      currency: "USD",
      baseCurrencyCode: "RUB",
      exchangeRateToBase: 0.333,
      feeMinor: 101,
      date: "2026-12-20",
      categoryId: null,
    });
    const totals = analyticsTotals([t], "RUB", []);
    expect(totals.fees).toBe(34); // round(101×0.333) — единственное округление
  });
});

// ---------------------------------------------------------------------------
// v2.1.3 (W-2): итоги дня — группировка с конвертацией в базовую валюту
// (txAmountInBase → pickRate), пометка «смешанные валюты», пропуск без курса.
// ---------------------------------------------------------------------------
describe("v2.1.3 (W-2) — dayGroups: итоги дня в базовой валюте", () => {
  it("мультивалютный день: суммы конвертируются (снимок exchangeRateToBase), mixedCurrencies = true", () => {
    const rub = tx({ id: "t-rub", type: "expense", amountMinor: 50000, date: "2026-12-20" }); // 500 RUB
    const usd = tx({
      id: "t-usd",
      type: "expense",
      amountMinor: 1000,
      currency: "USD",
      baseCurrencyCode: "RUB",
      exchangeRateToBase: 90,
      date: "2026-12-20",
      categoryId: null,
    }); // 1000¢ × 90 = 900 RUB
    const groups = dayGroups([rub, usd], "RUB", []);
    expect(groups).toHaveLength(1);
    expect(groups[0].income).toBe(0);
    expect(groups[0].expense).toBe(140000); // 500 + 900 RUB, а не 51000 «единиц»
    expect(groups[0].mixedCurrencies).toBe(true);
    expect(groups[0].skippedWithoutRate).toBe(0);
    expect(groups[0].items).toHaveLength(2);
  });

  it("живой курс по pickRate (прямая пара) — конвертация без снимка", () => {
    const t = tx({
      id: "t-eur",
      type: "expense",
      amountMinor: 2000,
      currency: "EUR",
      baseCurrencyCode: "EUR", // операция создана в базе EUR — снимок не поможет
      exchangeRateToBase: 1,
      date: "2026-12-20",
      categoryId: null,
    });
    const groups = dayGroups([t], "RUB", [
      { fromCurrency: "EUR", toCurrency: "RUB", rate: 100, source: "manual" },
    ]);
    expect(groups[0].expense).toBe(200000); // 20 EUR × 100
    expect(groups[0].mixedCurrencies).toBe(false); // одна валюта — пометки нет
    expect(groups[0].skippedWithoutRate).toBe(0);
  });

  it("курса нет — операция пропущена из итога и посчитана в skippedWithoutRate", () => {
    const rub = tx({ id: "t-rub", type: "expense", amountMinor: 50000, date: "2026-12-20" });
    const noRate = tx({
      id: "t-usd",
      type: "expense",
      amountMinor: 1000,
      currency: "USD",
      baseCurrencyCode: "USD",
      exchangeRateToBase: 1,
      date: "2026-12-20",
      categoryId: null,
    });
    const groups = dayGroups([rub, noRate], "RUB", []);
    expect(groups[0].expense).toBe(50000); // только RUB
    expect(groups[0].skippedWithoutRate).toBe(1);
    expect(groups[0].mixedCurrencies).toBe(false); // пропущенная валюта не «смешивает» итог
    expect(groups[0].items).toHaveLength(2); // операция остаётся в ленте дня
  });

  it("переводы не входят в итоги дня, но остаются в items; дни — по убыванию даты", () => {
    const tr = tx({ id: "t-tr", type: "transfer", amountMinor: 100000, date: "2026-12-19", categoryId: null, feeMinor: 0 });
    const inc = tx({ id: "t-inc", type: "income", amountMinor: 70000, date: "2026-12-19" });
    const exp = tx({ id: "t-exp", type: "expense", amountMinor: 30000, date: "2026-12-20" });
    const groups = dayGroups([tr, inc, exp], "RUB", []);
    expect(groups.map((g) => g.date)).toEqual(["2026-12-20", "2026-12-19"]);
    expect(groups[0].expense).toBe(30000);
    expect(groups[1].income).toBe(70000);
    expect(groups[1].expense).toBe(0); // перевод в итог не попал
    expect(groups[1].items.map((i) => i.id)).toEqual(["t-tr", "t-inc"]); // порядок ленты сохранён
  });

  it("доходы и расходы одной валюты: mixed = false; две валюты — mixed = true", () => {
    const d1 = [
      tx({ id: "a1", type: "income", amountMinor: 100, date: "2026-12-20" }),
      tx({ id: "a2", type: "expense", amountMinor: 100, date: "2026-12-20", categoryId: null }),
    ];
    expect(dayGroups(d1, "RUB", [])[0].mixedCurrencies).toBe(false);
    const d2 = [
      ...d1,
      tx({ id: "a3", type: "expense", amountMinor: 100, currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90, date: "2026-12-20", categoryId: null }),
    ];
    expect(dayGroups(d2, "RUB", [])[0].mixedCurrencies).toBe(true);
  });
});
