/**
 * Бюджеты: расчётный период от дня зарплаты, статусы 80/100%, rollover (T1.5).
 * Чистые функции над Budget/Transaction — без БД.
 *
 * Ключевые правила ТЗ:
 *  - FamilySettings.budgetPeriodStartDay (1..28): при startDay = 10 дата
 *    2026-12-05 входит в период 2026-11-10 .. 2026-12-09 (monthKey "2026-11");
 *  - каждый Budget хранит СВОЙ periodStartDay и currency: смена настроек
 *    семьи не перекраивает закрытые прошлые периоды (isLocked = true);
 *  - расход в валюте бюджета: Math.round(amountMinor * exchangeRateToBase)
 *    для операций с tx.baseCurrencyCode === budget.currency (+ feeMinor для
 *    __total__), БЕЗ transfer и tombstones;
 *  - индикация: < 80% зелёный; 80–99% янтарный; >= 100% красный + перерасход.
 */
import { Budget, Transaction } from "@/db/schema";
import { convertMinor, RateLike } from "./rates";

export const TOTAL_BUDGET_CATEGORY_ID = "__total__";

export interface BudgetPeriod {
  /** "YYYY-MM" месяца-НАЧАЛА расчётного периода. */
  monthKey: string;
  from: string; // "YYYY-MM-DD" включительно
  to: string; // "YYYY-MM-DD" включительно (последний день периода)
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function isoDate(year: number, monthIdx0: number, day: number): string {
  return `${year}-${pad(monthIdx0 + 1)}-${pad(day)}`;
}

function clampStartDay(startDay: number): number {
  // startDay ограничен 1..28 по схеме (безопасно для всех месяцев).
  return Math.min(Math.max(Math.round(startDay), 1), 28);
}

/** Период, в который попадает дата `dateIso` при данном startDay (T1.5.1). */
export function getBudgetPeriod(dateIso: string, startDay: number): BudgetPeriod {
  const day = clampStartDay(startDay);
  const d = new Date(`${dateIso}T00:00:00Z`);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth(); // 0-based
  const dom = d.getUTCDate();
  // Период с днём startDay: [startDay месяца M .. (startDay - 1) месяца M+1].
  const startY = dom >= day || day === 1 ? y : m === 0 ? y - 1 : y;
  const startM = dom >= day ? m : m === 0 ? 11 : m - 1;
  const from = isoDate(startY, startM, day);
  let to: string;
  if (day === 1) {
    // Календарный месяц: to = последний день стартового месяца.
    const last = new Date(Date.UTC(startY, startM + 1, 0)).getUTCDate();
    to = isoDate(startY, startM, last);
  } else {
    const endM = startM === 11 ? 0 : startM + 1;
    const endY = startM === 11 ? startY + 1 : startY;
    to = isoDate(endY, endM, day - 1);
  }
  return { monthKey: `${startY}-${pad(startM + 1)}`, from, to };
}

/** Период по monthKey (месяц-НАЧАЛО периода) и startDay. */
export function periodFromMonthKey(monthKey: string, startDay: number): BudgetPeriod {
  const day = clampStartDay(startDay);
  const y = Number(monthKey.slice(0, 4));
  const m = Number(monthKey.slice(5, 7)) - 1; // 0-based
  const from = isoDate(y, m, day);
  let to: string;
  if (day === 1) {
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    to = isoDate(y, m, last);
  } else {
    const endM = m === 11 ? 0 : m + 1;
    const endY = m === 11 ? y + 1 : y;
    to = isoDate(endY, endM, day - 1);
  }
  return { monthKey, from, to };
}

/** Сравнение периодов по их месяцу начала ("2026-11" < "2026-12"). */
export function isPeriodLocked(monthKey: string, currentPeriodMonthKey: string): boolean {
  return monthKey < currentPeriodMonthKey;
}

export interface SpendResult {
  /** Потрачено в валюте бюджета (минорные единицы). */
  spent: number;
  /** Операции, пропущенные из-за отсутствия курса (baseCurrencyCode ≠ currency). */
  skipped: number;
}

export interface SpendTx
  extends Pick<Transaction, "type" | "amountMinor" | "feeMinor" | "currency" | "baseCurrencyCode" | "exchangeRateToBase" | "deletedAt"> {
  id: string;
}

/**
 * Расход по бюджету за период (T1.5.3). Передаются ТОЛЬКО операции периода
 * (from..to). Валюта бюджета сопоставляется с tx.baseCurrencyCode:
 *  - совпадает → Math.round(amountMinor * exchangeRateToBase);
 *  - не совпадает → конвертация по сохранённому курсу (manual > auto) base→budget;
 *    курса нет → операция пропускается (skipped++), чтобы не смешивать валюты.
 */
export function spentForBudget(
  txs: readonly SpendTx[],
  budget: Pick<Budget, "categoryId" | "currency">,
  rates: readonly RateLike[] = [],
): SpendResult {
  let spent = 0;
  let skipped = 0;
  for (const t of txs) {
    if (t.deletedAt || t.type !== "expense") continue;
    const converted = toBudgetCurrency(t, budget.currency, rates);
    if (converted === null) {
      skipped++;
      continue;
    }
    spent += converted;
  }
  if (budget.categoryId === TOTAL_BUDGET_CATEGORY_ID) {
    for (const t of txs) {
      if (t.deletedAt || t.type !== "transfer") continue;
      if (t.baseCurrencyCode === budget.currency) {
        spent += Math.round((t.feeMinor || 0) * (t.exchangeRateToBase || 1));
      } else {
        // Комиссия уже в baseCurrencyCode; конвертация base→budget.
        const feeBase = Math.round((t.feeMinor || 0) * (t.exchangeRateToBase || 1));
        const converted = convertMinor(feeBase, rateFor(t.baseCurrencyCode, budget.currency, rates));
        if (converted > 0) spent += converted;
      }
    }
  }
  return { spent, skipped };
}

function rateFor(from: string, to: string, rates: readonly RateLike[]): number {
  if (from === to) return 1;
  for (const r of rates) {
    if (r.fromCurrency === from && r.toCurrency === to && Number.isFinite(r.rate) && r.rate > 0) return r.rate;
    if (r.fromCurrency === to && r.toCurrency === from && Number.isFinite(r.rate) && r.rate > 0) return 1 / r.rate;
  }
  return 0; // курса нет → сумма 0 (учтена в skipped только для расходов)
}

function toBudgetCurrency(
  t: SpendTx,
  budgetCurrency: string,
  rates: readonly RateLike[],
): number | null {
  if (t.baseCurrencyCode === budgetCurrency) {
    return Math.round(t.amountMinor * (t.exchangeRateToBase || 1));
  }
  const rate = rateFor(t.baseCurrencyCode, budgetCurrency, rates);
  if (rate <= 0) return null;
  return Math.round(t.amountMinor * (t.exchangeRateToBase || 1) * rate);
}

export interface BudgetTier {
  percent: number; // 0..N (может быть > 100)
  tier: "ok" | "warn" | "over";
  /** Перерасход (минорные, > 0 только при tier === "over"). */
  overspend: number;
  /** Остаток до лимита (может быть отрицательным). */
  remaining: number;
}

export function budgetTier(spent: number, limit: number): BudgetTier {
  if (limit <= 0) return { percent: 0, tier: "ok", overspend: 0, remaining: limit };
  const percent = (spent / limit) * 100;
  const remaining = limit - spent;
  const overspend = spent > limit ? spent - limit : 0;
  const tier: BudgetTier["tier"] = percent >= 100 ? "over" : percent >= 80 ? "warn" : "ok";
  return { percent, tier, overspend, remaining };
}

/**
 * Эффективный лимит с учётом rollover (T1.5.5): остаток/перерасход предыдущего
 * периода той же категории переносится на текущий. rollover выключен по
 * умолчанию; перенос перерасхода уменьшает лимит (вплоть до отрицательного —
 * статус 100% покажется корректно).
 */
export function effectiveLimit(
  budget: Pick<Budget, "amountMinor" | "rolloverEnabled">,
  previous?: { limit: number; spent: number },
): number {
  if (!budget.rolloverEnabled || !previous) return budget.amountMinor;
  return budget.amountMinor + (previous.limit - previous.spent);
}
