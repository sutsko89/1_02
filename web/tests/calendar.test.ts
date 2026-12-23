/**
 * T3.2 DoD: сетка месяца Пн–Вс; маркеры факта (+доход / −расход) и прогнозные
 * пунктирные маркеры будущих RecurringRule БЕЗ дублей (применённый
 * автоплатёж = факт, не прогноз); нейтральная «0 трат»; forecast не дублирует
 * рекуррентную логику (использует plannedOccurrences/recurrence.ts).
 */
import { describe, expect, it, afterEach, vi } from "vitest";
import { buildMonthGrid, dayFacts, type CalendarFactTx } from "@/domain/calendar";
import { localTodayIso } from "@/domain/format";
import { RecurringRule } from "@/db/schema";

const baseMeta = {
  updatedAt: "2026-12-20T09:00:00.000Z",
  deletedAt: null,
  deviceId: "dev-1",
  authorId: "member-1",
};

const tx = (p: Partial<CalendarFactTx> & { id: string; date: string; type: CalendarFactTx["type"]; amountMinor: number }): CalendarFactTx =>
  ({
    currency: "RUB",
    baseCurrencyCode: "RUB",
    exchangeRateToBase: 1,
    deletedAt: null,
    ...p,
  }) as CalendarFactTx;

const rule = (p: Partial<RecurringRule> & { id: string; amountMinor: number; startDate: string }): RecurringRule =>
  ({
    type: "expense",
    currency: "RUB",
    accountId: "a",
    toAccountId: null,
    categoryId: "c",
    description: p.id,
    frequency: "monthly",
    interval: 1,
    daysOfWeek: null,
    dayOfMonth: 28,
    endDate: null,
    lastAppliedDate: null,
    skippedDates: [],
    isPaused: false,
    ...baseMeta,
    ...p,
  }) as RecurringRule;

describe("buildMonthGrid (T3.2.1)", () => {
  const december2026 = buildMonthGrid("2026-12", "2026-12-20", [], [], "RUB", []);

  it("сетка начинается с понедельника и покрывает месяц", () => {
    expect(december2026[0].weekday).toBe(1); // Пн
    expect(december2026).toHaveLength(35); // 1 дек 2026 = вторник → 5 недель (30 ноя .. 3 янв)
    const firstInMonth = december2026.find((c) => c.inMonth)!;
    expect(firstInMonth.date).toBe("2026-12-01");
    expect(firstInMonth.weekday).toBe(2); // вторник
    const last = december2026[december2026.length - 1];
    expect(last.date).toBe("2027-01-03");
    expect(last.inMonth).toBe(false);
    expect(december2026[0].date).toBe("2026-11-30"); // понедельник перед 1 декабря
  });

  it("7 дней в каждой неделе Пн..Вс", () => {
    for (let i = 0; i < december2026.length; i++) {
      expect(december2026[i].weekday).toBe((i % 7) + 1);
    }
  });
});

describe("маркеры факта (T3.2.2)", () => {
  it("+доход / −расход суммируются в базовой валюте", () => {
    const cells = buildMonthGrid(
      "2026-12",
      "2026-12-20",
      [
        tx({ id: "1", date: "2026-12-10", type: "income", amountMinor: 50000 }),
        tx({ id: "2", date: "2026-12-10", type: "expense", amountMinor: 30000 }),
        tx({ id: "3", date: "2026-12-11", type: "expense", amountMinor: 120000, currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 90 }),
        // перевод не считается тратой календаря
        tx({ id: "4", date: "2026-12-12", type: "transfer", amountMinor: 5000, toAccountId: "b" }),
        // tombstone исключён
        tx({ id: "5", date: "2026-12-13", type: "expense", amountMinor: 9999, deletedAt: "2026-12-14T00:00:00Z" }),
      ],
      [],
      "RUB",
      [],
    );
    const d10 = cells.find((c) => c.date === "2026-12-10")!;
    expect(d10.income).toBe(50000);
    expect(d10.expense).toBe(30000);
    const d11 = cells.find((c) => c.date === "2026-12-11")!;
    expect(d11.expense).toBe(120000 * 90); // USD → RUB
    expect(cells.find((c) => c.date === "2026-12-12")!.expense).toBe(0);
    expect(cells.find((c) => c.date === "2026-12-13")!.expense).toBe(0);
  });

  it("нейтральная отметка «0 трат»: прошедший день без трат и без прогноза", () => {
    const cells = buildMonthGrid("2026-12", "2026-12-20", [], [], "RUB", []);
    const d15 = cells.find((c) => c.date === "2026-12-15")!;
    expect(d15.zeroSpend).toBe(true); // прошло, трат нет
    const d25 = cells.find((c) => c.date === "2026-12-25")!;
    expect(d25.zeroSpend).toBe(false); // будущее — не «0 трат»
    const spent = buildMonthGrid("2026-12", "2026-12-20", [tx({ id: "1", date: "2026-12-16", type: "expense", amountMinor: 100 })], [], "RUB", []);
    expect(spent.find((c) => c.date === "2026-12-16")!.zeroSpend).toBe(false);
  });
});

describe("прогнозные маркеры без дублей (T3.2.2)", () => {
  it("будущий RecurringRule показывается пунктиром, применённый — только факт", () => {
    const appliedTx = tx({ id: "rec:r1:2026-12-28", date: "2026-12-28", type: "expense", amountMinor: 8000 });
    const rules = [rule({ id: "r1", amountMinor: 8000, startDate: "2026-01-28", dayOfMonth: 28 })];
    const cells = buildMonthGrid("2026-12", "2026-12-20", [appliedTx], rules, "RUB", [], new Set([appliedTx.id]));
    const d28 = cells.find((c) => c.date === "2026-12-28")!;
    // 28 декабря уже применён (операция существует) → факт, а НЕ прогноз
    expect(d28.forecast).toHaveLength(0);
    expect(d28.expense).toBe(8000);
    // А 28 января (за пределами месяца) не попадает в декабрь
  });

  it("неприменённое будущее срабатывание — прогноз ровно один раз", () => {
    const rules = [
      rule({ id: "r1", amountMinor: 8000, startDate: "2026-01-28", dayOfMonth: 28 }),
      rule({ id: "r2", amountMinor: 15000, startDate: "2026-01-20", dayOfMonth: 25, type: "income" }),
    ];
    const cells = buildMonthGrid("2026-12", "2026-12-20", [], rules, "RUB", []);
    const d28 = cells.find((c) => c.date === "2026-12-28")!;
    expect(d28.forecast).toHaveLength(1);
    expect(d28.forecast[0]).toMatchObject({ amountMinor: 8000, type: "expense" });
    const d25 = cells.find((c) => c.date === "2026-12-25")!;
    expect(d25.forecast).toHaveLength(1);
    expect(d25.forecast[0].type).toBe("income");
    // «0 трат» снят на днях с прогнозом (день ещё не прошёл — и так false)
  });

  it("прогноз не уходит в прошлое и не дублируется по датам", () => {
    // 5-е число уже прошло (today = 20-е) — в декабре прогноза нет; будущая дата 25-е — ровно одна
    const pastRule = rule({ id: "r-past", amountMinor: 1000, startDate: "2026-01-05", dayOfMonth: 5 });
    expect(buildMonthGrid("2026-12", "2026-12-20", [], [pastRule], "RUB", []).flatMap((c) => c.forecast)).toHaveLength(0);
    const rules = [rule({ id: "r", amountMinor: 1000, startDate: "2026-01-25", dayOfMonth: 25 })];
    const forecast = buildMonthGrid("2026-12", "2026-12-20", [], rules, "RUB", []).flatMap((c) => c.forecast);
    expect(forecast).toHaveLength(1);
    const dates = forecast.map((f) => f.date);
    expect(new Set(dates).size).toBe(dates.length);
  });
});

describe("dayFacts (T3.2.3)", () => {
  it("фактические операции дня без transfer и tombstones", () => {
    const facts = dayFacts(
      [
        tx({ id: "1", date: "2026-12-10", type: "expense", amountMinor: 100 }),
        tx({ id: "2", date: "2026-12-10", type: "transfer", amountMinor: 100, toAccountId: "b" }),
        tx({ id: "3", date: "2026-12-10", type: "expense", amountMinor: 100, deletedAt: "x" }),
        tx({ id: "4", date: "2026-12-11", type: "income", amountMinor: 100 }),
      ],
      "2026-12-10",
    );
    expect(facts.map((f) => f.id)).toEqual(["1"]);
  });
});

// ---------------------------------------------------------------------------
// v1.8.1 регрессия (P1.4/P1.5)
// ---------------------------------------------------------------------------
describe("v1.8.1: прогноз без воскрешения + cross-currency (P1.4/P1.5)", () => {
  it("удалённый автоплатёж (tombstone в existingTxIds) НЕ воскресает в прогнозе", () => {
    const rules = [rule({ id: "r1", amountMinor: 5000, startDate: "2026-01-25", dayOfMonth: 25 })];
    // Как было (баг): id только из факта listTransactions({}) — tombstone потерян,
    // удалённый автоплатёж 25 декабря «воскресает» как прогноз.
    const factOnly = new Set<string>();
    const cellsOld = buildMonthGrid("2026-12", "2026-12-20", [], rules, "RUB", [], factOnly);
    expect(cellsOld.find((c) => c.date === "2026-12-25")!.forecast).toHaveLength(1);
    // Как стало (фикс): listAllTransactionIds() отдаёт ВСЕ id, включая tombstone
    // rec:r1:2026-12-25 — прогноз пуст.
    const withTombstones = new Set(["rec:r1:2026-12-25", "tx-some-tombstone"]);
    const cellsNew = buildMonthGrid("2026-12", "2026-12-20", [], rules, "RUB", [], withTombstones);
    expect(cellsNew.find((c) => c.date === "2026-12-25")!.forecast).toHaveLength(0);
    // Дублей нет: применённый (не удалённый) автоплатёж показывается как факт.
    const applied = buildMonthGrid("2026-12", "2026-12-20", [tx({ id: "rec:r1:2026-12-25", date: "2026-12-25", type: "expense", amountMinor: 5000 })], rules, "RUB", [], new Set(["rec:r1:2026-12-25"]));
    expect(applied.find((c) => c.date === "2026-12-25")!.forecast).toHaveLength(0);
    expect(applied.find((c) => c.date === "2026-12-25")!.expense).toBe(5000);
  });

  it("t.currency === baseCurrency → amountMinor БЕЗ умножения на старый exchangeRateToBase", () => {
    // База сменилась RUB→USD: операция в USD с историческим снимком
    // baseCurrencyCode=RUB и exchangeRateToBase=90 (1 USD = 90 RUB).
    const t = tx({
      id: "t1",
      date: "2026-12-05",
      type: "expense",
      amountMinor: 500,
      currency: "USD",
      baseCurrencyCode: "RUB",
      exchangeRateToBase: 90,
    });
    const cells = buildMonthGrid("2026-12", "2026-12-20", [t], [], "USD", []);
    expect(cells.find((c) => c.date === "2026-12-05")!.expense).toBe(500); // было 45000 (баг)
  });
});

// ---------------------------------------------------------------------------
// v2.1.2 (P1-09): стартовый месяц календаря — по локальной дате устройства
// ---------------------------------------------------------------------------

describe("v2.1.2 (P1-09) — стартовый месяц календаря по локальному времени", () => {
  const prevTz = process.env.TZ;
  afterEach(() => {
    process.env.TZ = prevTz;
    vi.useRealTimers();
  });

  it("2026-02-28T14:30:00Z при UTC+10 (= 2026-03-01 00:30 local): стартовый месяц 2026-03", () => {
    process.env.TZ = "Asia/Vladivostok";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-02-28T14:30:00Z"));
    // Новый код calendar-tab.tsx: useState(() => localTodayIso().slice(0, 7)).
    expect(localTodayIso().slice(0, 7)).toBe("2026-03");
    // Прежний баг — toISOString().slice(0, 7) давал UTC-месяц «2026-02».
    expect(new Date().toISOString().slice(0, 7)).toBe("2026-02");
  });
});
