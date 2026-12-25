/**
 * Продвинутая аналитика (T3.3): периоды, конвертация в базовую валюту,
 * donut с инвариантом, сравнение периодов, помесячные столбцы, топ-траты,
 * разрез по тегам. Чистые функции — без БД.
 *
 * Инварианты (ТЗ T3.3):
 *  - сумма сегментов donut СТРОГО равна общему расходу периода
 *    (обычные расходы + «Комиссии переводов» при feeMinor > 0);
 *  - переводы (amount/toAmount) целиком исключены из доходов/расходов —
 *    учитывается только их комиссия (feeMinor → системная строка
 *    __system_transfer_fee__);
 *  - операции с debtId !== null исключены из обычных доходов/расходов и
 *    вынесены отдельной строкой «Долги/возвраты»;
 *  - tombstones (deletedAt !== null) исключены везде;
 *  - операции с tx.baseCurrencyCode !== текущей базы пересчитываются по
 *    сохранённому ExchangeRate (manual > auto); курса нет → операция
 *    пропускается И в total, И в сегментах (инвариант не ломается),
 *    количество пропусков возвращается отдельно (предупреждение в UI).
 */
import { TRANSFER_FEE_CATEGORY_ID, TxLike } from "./balance";
import { RateLike, pickRate } from "./rates";
import { BudgetPeriod, getBudgetPeriod, periodFromMonthKey } from "./budgets";
import { localIso } from "./format";

export type AnalyticsPeriod = "week" | "budgetMonth" | "quarter" | "year" | "custom";

export const ANALYTICS_PERIOD_LABELS: Record<AnalyticsPeriod, string> = {
  week: "Неделя",
  budgetMonth: "Расчётный месяц",
  quarter: "Квартал",
  year: "Год",
  custom: "Свой",
};

function shiftMonths(iso: string, delta: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + delta;
  const ny = y + Math.floor(m / 12);
  const nm = ((m % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  return `${ny}-${String(nm + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDays(iso: string, days: number): string {
  // v2.1.2 (P3): чистая UTC-арифметика по календарным дням (по аналогии с
  // shiftMonths) — без DST-сдвига: локальный `new Date(...)+86_400_000`
  // в зонах с переходом на зимнее/летнее время на границе дня с 25 часами
  // возвращал ТОТ ЖЕ день (потеря суток) вместо следующего.
  const next = new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000);
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`;
}

export interface AnalyticsRange {
  from: string;
  to: string;
  prevFrom: string;
  prevTo: string;
  period: BudgetPeriod | null; // только для budgetMonth
}

/** Диапазон периода + диапазон предыдущего периода той же длины (для сравнения). */
export function analyticsRange(
  period: AnalyticsPeriod,
  today: string,
  budgetPeriodStartDay: number,
  custom?: { from: string; to: string },
): AnalyticsRange {
  if (period === "budgetMonth") {
    const bp = getBudgetPeriod(today, budgetPeriodStartDay);
    const prevKeyMonth = (() => {
      const y = Number(bp.monthKey.slice(0, 4));
      const m = Number(bp.monthKey.slice(5, 7)) - 1;
      const py = m === 0 ? y - 1 : y;
      const pm = m === 0 ? 11 : m - 1;
      return `${py}-${String(pm + 1).padStart(2, "0")}`;
    })();
    const prev = periodFromMonthKey(prevKeyMonth, budgetPeriodStartDay);
    return { from: bp.from, to: bp.to, prevFrom: prev.from, prevTo: prev.to, period: bp };
  }
  if (period === "custom" && custom?.from && custom?.to) {
    const days = Math.round((Date.parse(`${custom.to}T00:00:00Z`) - Date.parse(`${custom.from}T00:00:00Z`)) / 86_400_000) + 1;
    const prevTo = addDays(custom.from, -1);
    const prevFrom = addDays(prevTo, -(days - 1));
    return { from: custom.from, to: custom.to, prevFrom, prevTo, period: null };
  }
  const iso = (d: Date): string => localIso(d);
  const now = new Date(`${today}T00:00:00`);
  if (period === "week") {
    const from = iso(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6));
    return { from, to: today, prevFrom: addDays(from, -7), prevTo: addDays(from, -1), period: null };
  }
  if (period === "quarter") {
    const from = shiftMonths(today, -2).slice(0, 8) + "01";
    return { from, to: today, prevFrom: shiftMonths(from, -3), prevTo: addDays(from, -1), period: null };
  }
  if (period === "custom") {
    // Даты «Своего» периода ещё не выбраны — нейтральный дефолт: текущий
    // расчётный месяц (а не 12 месяцев, как раньше).
    const bp = getBudgetPeriod(today, budgetPeriodStartDay);
    const prevKeyMonth = (() => {
      const y = Number(bp.monthKey.slice(0, 4));
      const m = Number(bp.monthKey.slice(5, 7)) - 1;
      const py = m === 0 ? y - 1 : y;
      const pm = m === 0 ? 11 : m - 1;
      return `${py}-${String(pm + 1).padStart(2, "0")}`;
    })();
    const prev = periodFromMonthKey(prevKeyMonth, budgetPeriodStartDay);
    return { from: bp.from, to: bp.to, prevFrom: prev.from, prevTo: prev.to, period: bp };
  }
  // year: 12 календарных месяцев
  const from = shiftMonths(today, -11).slice(0, 8) + "01";
  return { from, to: today, prevFrom: shiftMonths(from, -12), prevTo: addDays(from, -1), period: null };
}

export interface AnalyticsTx extends TxLike {
  date: string;
  debtId?: string | null;
  tagIds?: string[];
}

/** Сумма операции в ТЕКУЩЕЙ базовой валюте; null — курса нет (пропуск). */
export function txAmountInBase(
  t: Pick<AnalyticsTx, "amountMinor" | "currency" | "baseCurrencyCode" | "exchangeRateToBase">,
  currentBase: string,
  rates: readonly RateLike[],
): number | null {
  if (t.currency === currentBase) return t.amountMinor;
  if (t.baseCurrencyCode === currentBase) return Math.round(t.amountMinor * (t.exchangeRateToBase || 1));
  const rate = pickRate(rates, t.currency, currentBase);
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(t.amountMinor * rate);
}

export interface AnalyticsTotals {
  /** Обычные доходы (без transfer и debt) в базовой валюте. */
  income: number;
  /** Обычные расходы (без transfer и debt) в базовой валюте. */
  expense: number;
  /** Комиссии переводов (feeMinor, конвертированные) в базовой валюте. */
  fees: number;
  /** Общий расход: expense + fees — ровно столько входит в donut. */
  expenseTotal: number;
  /** «Долги/возвраты»: отток по операциям с debtId !== null (в базовой). */
  debtOutflow: number;
  /** «Долги/возвраты»: приток по операциям с debtId !== null. */
  debtInflow: number;
  /** Пропущено без курса (не вошли ни в totals, ни в сегменты). */
  skippedWithoutRate: number;
}

/**
 * Комиссия перевода (feeMinor, хранится в валюте счёта-источника) в ТЕКУЩЕЙ
 * базовой валюте; null — курса нет (пропуск). v1.8.1 (P1.5): три ветки —
 *  - t.currency === currentBase → feeMinor КАК ЕСТЬ (умножение на сохранённый
 *    exchangeRateToBase давало fee × старый курс после смены базы);
 *  - t.baseCurrencyCode === currentBase → feeMinor × exchangeRateToBase
 *    (снимок курса операции);
 *  - иначе → конвертация из t.baseCurrencyCode в currentBase по pickRate().
 * v2.1.2 (P3): в третьей ветке ОДНО округление в конце — раньше двойное
 * Math.round (fee→base, затем base→current) накапливал ±1 минорную единицу.
 */
function feeInBase(
  t: Pick<AnalyticsTx, "currency" | "baseCurrencyCode" | "exchangeRateToBase" | "feeMinor">,
  currentBase: string,
  rates: readonly RateLike[],
): number | null {
  const fee = t.feeMinor || 0;
  if (fee <= 0) return 0;
  if (t.currency === currentBase) return fee;
  if (t.baseCurrencyCode === currentBase) return Math.round(fee * (t.exchangeRateToBase || 1));
  const rate = pickRate(rates, t.baseCurrencyCode, currentBase);
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(fee * (t.exchangeRateToBase || 1) * rate);
}

/** Итоги периода с инвариантами T3.3. */
export function analyticsTotals(txs: readonly AnalyticsTx[], currentBase: string, rates: readonly RateLike[]): AnalyticsTotals {
  let income = 0;
  let expense = 0;
  let fees = 0;
  let debtOutflow = 0;
  let debtInflow = 0;
  let skipped = 0;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.debtId != null) {
      // Долги/возвраты — отдельная строка, из обычных доходов/расходов исключены.
      const amount = txAmountInBase(t, currentBase, rates);
      if (amount === null) {
        skipped++;
        continue;
      }
      if (t.type === "expense") debtOutflow += amount;
      else if (t.type === "income") debtInflow += amount;
      continue;
    }
    if (t.type === "transfer") {
      if ((t.feeMinor || 0) > 0) {
        const fee = feeInBase(t, currentBase, rates);
        if (fee === null) skipped++;
        else fees += fee;
      }
      continue;
    }
    const amount = txAmountInBase(t, currentBase, rates);
    if (amount === null) {
      skipped++;
      continue;
    }
    if (t.type === "income") income += amount;
    else if (t.type === "expense") expense += amount;
  }
  return { income, expense, fees, expenseTotal: expense + fees, debtOutflow, debtInflow, skippedWithoutRate: skipped };
}

export interface DayGroup<T = unknown> {
  date: string; // "YYYY-MM-DD"
  /** Доходы дня в базовой валюте (операции без курса не входят). */
  income: number;
  /** Расходы дня в базовой валюте (операции без курса не входят). */
  expense: number;
  /**
   * v2.1.3 (W-2): в дне вошли доходы/расходы больше чем в одной валюте —
   * в UI помечается «смешанные валюты» (итоги дня показаны в базовой).
   */
  mixedCurrencies: boolean;
  /** Сколько доходов/расходов дня пропущено из итога: курса нет (pickRate → null). */
  skippedWithoutRate: number;
  /** Все операции дня (включая переводы и пропущенные без курса) в исходном порядке. */
  items: T[];
}

/**
 * v2.1.3 (W-2): группировка ленты по датам с итогами дня в ТЕКУЩЕЙ базовой
 * валюте. Раньше заголовок дня складывал amountMinor в СВОИХ валютах операций
 * (10 USD + 500 RUB = 510 «безымянных единиц») — итог был верен только для
 * одноязычного дня. Теперь каждая операция конвертируется txAmountInBase
 * (снимок exchangeRateToBase для tx.baseCurrencyCode === currentBase, иначе
 * живой курс по pickRate; курса нет → пропуск с подсчётом, как в
 * analyticsTotals — единые инварианты со «Статистикой» и сводкой периода).
 * Переводы в итогах дня не участвуют (как и раньше), но остаются в items.
 * Операции с debtId в заголовке дня учитываются (как раньше), но теперь
 * тоже в базовой валюте. Дни сортируются по убыванию даты.
 */
export function dayGroups<T extends AnalyticsTx>(txs: readonly T[], currentBase: string, rates: readonly RateLike[]): DayGroup<T>[] {
  const byDate = new Map<string, { income: number; expense: number; currencies: Set<string>; skipped: number; items: T[] }>();
  for (const t of txs) {
    const g = byDate.get(t.date) ?? { income: 0, expense: 0, currencies: new Set<string>(), skipped: 0, items: [] };
    if (t.type === "income" || t.type === "expense") {
      const amount = txAmountInBase(t, currentBase, rates);
      if (amount === null) {
        g.skipped += 1;
      } else {
        if (t.type === "income") g.income += amount;
        else g.expense += amount;
        g.currencies.add(t.currency);
      }
    }
    g.items.push(t);
    byDate.set(t.date, g);
  }
  return Array.from(byDate.entries())
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([date, g]) => ({
      date,
      income: g.income,
      expense: g.expense,
      mixedCurrencies: g.currencies.size > 1,
      skippedWithoutRate: g.skipped,
      items: g.items,
    }));
}

export interface DonutSegment {
  /** categoryId | "__system_transfer_fee__" | "__uncategorized__". */
  key: string;
  label: string;
  amountMinor: number;
  isSystem?: boolean;
}

/**
 * Сегменты donut по категориям + системная строка комиссий. Сумма сегментов
 * === totals.expenseTotal (инвариант: один и тот же пропуск без курса).
 */
export function expenseSegments(
  txs: readonly AnalyticsTx[],
  currentBase: string,
  rates: readonly RateLike[],
  categoryLabels: ReadonlyMap<string, string> = new Map(),
): { segments: DonutSegment[]; total: number; skipped: number } {
  const map = new Map<string, number>();
  let fees = 0;
  let skipped = 0;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.debtId != null) continue; // долги — отдельная строка вне donut
    if (t.type === "expense") {
      const amount = txAmountInBase(t, currentBase, rates);
      if (amount === null) {
        skipped++;
        continue;
      }
      const key = t.categoryId ?? "__uncategorized__";
      map.set(key, (map.get(key) ?? 0) + amount);
    } else if (t.type === "transfer" && (t.feeMinor || 0) > 0) {
      // Комиссия в текущей базовой валюте (v1.8.1: три ветки feeInBase —
      // t.currency === base → feeMinor как есть, без умножения на старый курс).
      const fee = feeInBase(t, currentBase, rates);
      if (fee === null) skipped++;
      else fees += fee;
    }
  }
  const segments: DonutSegment[] = Array.from(map.entries()).map(([key, amountMinor]) => ({
    key,
    label: categoryLabels.get(key) ?? (key === "__uncategorized__" ? "Без категории" : key),
    amountMinor,
  }));
  segments.sort((a, b) => b.amountMinor - a.amountMinor);
  if (fees > 0) {
    segments.push({ key: TRANSFER_FEE_CATEGORY_ID, label: "Комиссии переводов", amountMinor: fees, isSystem: true });
  }
  const total = segments.reduce((acc, s) => acc + s.amountMinor, 0);
  return { segments, total, skipped };
}

export interface CategoryComparison {
  key: string;
  label: string;
  current: number;
  previous: number;
  /** Изменение в процентах: null, если нет базы сравнения (было 0). */
  percent: number | null;
}

/** Сравнение расходов по категориям с предыдущим периодом (+X% / −Y%). */
export function compareWithPrevious(
  currentTxs: readonly AnalyticsTx[],
  previousTxs: readonly AnalyticsTx[],
  currentBase: string,
  rates: readonly RateLike[],
  categoryLabels: ReadonlyMap<string, string> = new Map(),
): CategoryComparison[] {
  const current = expenseSegments(currentTxs, currentBase, rates, categoryLabels);
  const previous = expenseSegments(previousTxs, currentBase, rates, categoryLabels);
  const prevMap = new Map(previous.segments.map((s) => [s.key, s.amountMinor]));
  const keys = new Set<string>([...current.segments.map((s) => s.key), ...prevMap.keys()]);
  const out: CategoryComparison[] = [];
  for (const key of keys) {
    const label = categoryLabels.get(key) ?? (key === "__uncategorized__" ? "Без категории" : key === TRANSFER_FEE_CATEGORY_ID ? "Комиссии переводов" : key);
    const currentValue = current.segments.find((s) => s.key === key)?.amountMinor ?? 0;
    const prevValue = prevMap.get(key) ?? 0;
    out.push({
      key,
      label,
      current: currentValue,
      previous: prevValue,
      percent: prevValue > 0 ? ((currentValue - prevValue) / prevValue) * 100 : null,
    });
  }
  out.sort((a, b) => b.current - a.current || b.previous - a.previous);
  return out;
}

export interface MonthlyBar {
  key: string; // "YYYY-MM"
  label: string;
  income: number;
  expense: number;
  net: number;
}

/** Столбчатый график «Доходы vs Расходы» за N месяцев + линия чистого остатка. */
export function monthlyBars(
  txs: readonly AnalyticsTx[],
  months: 6 | 12,
  today: string,
  currentBase: string,
  rates: readonly RateLike[],
  monthLabelOf: (monthKey: string) => string,
): MonthlyBar[] {
  const now = new Date(`${today}T00:00:00`);
  const buckets: MonthlyBar[] = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    buckets.push({ key, label: monthLabelOf(key), income: 0, expense: 0, net: 0 });
  }
  const index = new Map(buckets.map((b) => [b.key, b]));
  for (const t of txs) {
    if (t.deletedAt) continue;
    const b = index.get(t.date.slice(0, 7));
    if (!b) continue;
    // v2.0.0 (хвост v1.8.1): комиссия transfer считается ДО раннего выхода по
    // txAmountInBase === null — перевод между тремя валютами без курса для
    // основной суммы, но с вычислимой комиссией, всё равно попадает в
    // «Комиссии переводов» месяца (раньше терялся: amount null → continue).
    if (t.debtId == null && t.type === "transfer" && (t.feeMinor || 0) > 0) {
      const fee = feeInBase(t, currentBase, rates);
      if (fee !== null) {
        b.expense += fee;
        b.net -= fee;
      }
      continue; // суммы перевода (amount/toAmount) исключены из доходов/расходов
    }
    const amount = txAmountInBase(t, currentBase, rates);
    if (amount === null) continue;
    if (t.debtId != null) continue; // долги — вне обычных доходов/расходов
    if (t.type === "income") {
      b.income += amount;
      b.net += amount;
    } else if (t.type === "expense") {
      b.expense += amount;
      b.net -= amount;
    }
  }
  return buckets;
}

export interface TopSpend {
  txId: string;
  date: string;
  label: string;
  amountMinor: number;
  currency: string;
}

/** Топ-N крупных трат периода (отдельные операции, обычные расходы). */
export function topSpends(
  txs: readonly AnalyticsTx[],
  currentBase: string,
  rates: readonly RateLike[],
  categoryLabels: ReadonlyMap<string, string> = new Map(),
  limit = 5,
): TopSpend[] {
  const rows: TopSpend[] = [];
  for (const t of txs) {
    if (t.deletedAt || t.type !== "expense" || t.debtId != null) continue;
    const amount = txAmountInBase(t, currentBase, rates);
    if (amount === null || amount <= 0) continue;
    const label = (t.categoryId ? categoryLabels.get(t.categoryId) : undefined) ?? (t.categoryId ? t.categoryId : "Без категории");
    rows.push({ txId: t.id, date: t.date, label, amountMinor: amount, currency: currentBase });
  }
  rows.sort((a, b) => b.amountMinor - a.amountMinor);
  return rows.slice(0, limit);
}

export interface TagSlice {
  tagId: string;
  label: string;
  amountMinor: number;
}

/** Разрез расходов по тегам (суммы в базовой валюте), по убыванию. */
export function spendByTags(
  txs: readonly AnalyticsTx[],
  currentBase: string,
  rates: readonly RateLike[],
  tagLabels: ReadonlyMap<string, string>,
): TagSlice[] {
  const map = new Map<string, number>();
  for (const t of txs) {
    if (t.deletedAt || t.type !== "expense" || t.debtId != null) continue;
    const amount = txAmountInBase(t, currentBase, rates);
    if (amount === null) continue;
    for (const tagId of t.tagIds ?? []) {
      map.set(tagId, (map.get(tagId) ?? 0) + amount);
    }
  }
  return Array.from(map.entries())
    .map(([tagId, amountMinor]) => ({ tagId, label: tagLabels.get(tagId) ?? `#${tagId}`, amountMinor }))
    .sort((a, b) => b.amountMinor - a.amountMinor);
}
