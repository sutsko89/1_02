/**
 * Финансовый календарь (T3.2): сетка месяца Пн–Вс с маркерами
 * «факт» (+доход / −расход) и «прогноз» (пунктирные будущие RecurringRule).
 * Чистая логика без БД; повторная логика повторов НЕ дублируется —
 * используется plannedOccurrences из overview.ts (обёртка над recurrence.ts).
 *
 * Правила (ТЗ T3.2):
 *  - факт: операции дня, конвертированные в базовую валюту;
 *  - прогноз: только БУДУЩИЕ даты (строго после today), без дублей —
 *    уже применённые дни автоплатежей (rec:<ruleId>:<date> существует)
 *    показываются как факт, а не как прогноз;
 *  - нейтральная отметка «0 трат»: прошедший день месяца без фактических
 *    трат и без прогноза.
 */
import { RateLike, pickRate } from "./rates";
import { PlannedOccurrence, PlannedRuleLike, plannedOccurrences } from "./overview";

export interface CalendarFactTx {
  id: string;
  date: string;
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: string;
  baseCurrencyCode: string;
  exchangeRateToBase: number;
  deletedAt: string | null;
  debtId?: string | null;
  toAccountId?: string | null;
  description?: string;
  categoryId?: string | null;
}

export interface CalendarDayCell {
  date: string; // "YYYY-MM-DD"
  inMonth: boolean;
  /** 1..7 (Пн..Вс). */
  weekday: number;
  /** Факт: доход/расход в базовой валюте (переводы не считаются тратами). */
  income: number;
  expense: number;
  /** Прогноз будущих платежей этого дня (доходы и расходы). */
  forecast: PlannedOccurrence[];
  /** Прошедший день месяца: фактических трат нет и прогноза нет. */
  zeroSpend: boolean;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Сумма операции в базовой валюте; null — курса нет (в календаре — 0). */
function inBase(t: CalendarFactTx, baseCurrency: string, rates: readonly RateLike[]): number {
  // v1.8.1: операция УЖЕ в текущей базовой валюте — её сохранённый
  // exchangeRateToBase относится к СТАРОЙ базе (смена baseCurrency) и
  // умножать на него нельзя (иначе сумма × старый курс).
  if (t.currency === baseCurrency) return t.amountMinor;
  // Снимок baseCurrencyCode исторический: если совпадает с текущей базой —
  // используем сохранённый exchangeRateToBase; иначе курс на текущую базу.
  if (t.baseCurrencyCode === baseCurrency) return Math.round(t.amountMinor * (t.exchangeRateToBase || 1));
  const rate = pickRate(rates, t.currency, baseCurrency);
  return rate === null ? 0 : Math.round(t.amountMinor * rate);
}

/**
 * Сетка месяца (6 недель × 7 дней, начало — понедельник). Факт/прогноз
 * считаются для всех видимых дней (включая соседние месяцы).
 */
export function buildMonthGrid(
  monthKey: string, // "YYYY-MM"
  today: string,
  txs: readonly CalendarFactTx[],
  rules: readonly PlannedRuleLike[],
  baseCurrency: string,
  rates: readonly RateLike[],
  existingTxIds?: ReadonlySet<string>,
): CalendarDayCell[] {
  const year = Number(monthKey.slice(0, 4));
  const monthIdx = Number(monthKey.slice(5, 7)) - 1;
  const first = new Date(Date.UTC(year, monthIdx, 1));
  const lastDay = new Date(Date.UTC(year, monthIdx + 1, 0)).getUTCDate();
  // ISO weekday понедельника: getUTCDay() 0=Вс → 7.
  const firstWd = first.getUTCDay() === 0 ? 7 : first.getUTCDay();
  const cellsTotal = Math.ceil((firstWd - 1 + lastDay) / 7) * 7;

  const ids = existingTxIds ?? new Set(txs.map((t) => t.id));
  // Прогноз: все будущие даты месяца (строго после today); месячная граница
  // ограничивает интервал (today..конец видимой сетки].
  const gridLast = new Date(Date.UTC(year, monthIdx, 1 + cellsTotal - 1));
  const gridLastIso = `${gridLast.getUTCFullYear()}-${pad(gridLast.getUTCMonth() + 1)}-${pad(gridLast.getUTCDate())}`;
  const forecast = plannedOccurrences(rules, today, gridLastIso, ids);

  const byDate = new Map<string, { income: number; expense: number }>();
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.type === "transfer") continue; // переводы — не траты/доходы календаря
    const converted = inBase(t, baseCurrency, rates);
    const entry = byDate.get(t.date) ?? { income: 0, expense: 0 };
    if (t.type === "income") entry.income += converted;
    else entry.expense += converted;
    byDate.set(t.date, entry);
  }

  const forecastByDate = new Map<string, PlannedOccurrence[]>();
  for (const p of forecast) {
    const list = forecastByDate.get(p.date) ?? [];
    list.push(p);
    forecastByDate.set(p.date, list);
  }

  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < cellsTotal; i++) {
    const d = new Date(Date.UTC(year, monthIdx, 1 + i - (firstWd - 1)));
    const iso = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    const inMonth = d.getUTCMonth() === monthIdx;
    const wd = d.getUTCDay() === 0 ? 7 : d.getUTCDay();
    const fact = byDate.get(iso) ?? { income: 0, expense: 0 };
    const dayForecast = forecastByDate.get(iso) ?? [];
    const isPast = iso < today;
    cells.push({
      date: iso,
      inMonth,
      weekday: wd,
      income: fact.income,
      expense: fact.expense,
      forecast: dayForecast,
      zeroSpend: inMonth && isPast && fact.expense === 0 && dayForecast.length === 0,
    });
  }
  return cells;
}

/** Фактические операции дня (без transfer/tombstones), порядок — как переданы. */
export function dayFacts(txs: readonly CalendarFactTx[], date: string): CalendarFactTx[] {
  return txs.filter((t) => !t.deletedAt && t.date === date && t.type !== "transfer");
}
