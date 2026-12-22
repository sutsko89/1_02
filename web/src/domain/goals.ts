/**
 * Финансовые цели (копилки) (T3.4): чистая логика расчётов без БД.
 *
 *  - прогресс: текущий остаток привязанного счёта (type="savings") в валюте
 *    цели; пополнение = обычный transfer на этот счёт (не портит расходы);
 *  - «откладывать X/мес»: если задана targetDate — (target − current),
 *    разложенное на оставшиеся месяцы (минимум 1).
 */
import { Goal } from "@/db/schema";
import { RateLike, pickRate } from "./rates";
import { diffCalendarDays } from "./overview";

/** Остаток счёта цели, приведённый к валюте цели; null — курса нет. */
export function goalBalanceInGoalCurrency(
  balanceInAccountCurrency: number,
  accountCurrency: string,
  goal: Pick<Goal, "currency">,
  rates: readonly RateLike[],
): number | null {
  if (accountCurrency === goal.currency) return balanceInAccountCurrency;
  const rate = pickRate(rates, accountCurrency, goal.currency);
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(balanceInAccountCurrency * rate);
}

/** Прогресс 0..N (может превышать 100%). */
export function goalPercent(currentMinor: number, goal: Pick<Goal, "targetMinor">): number {
  if (goal.targetMinor <= 0) return 0;
  return (currentMinor / goal.targetMinor) * 100;
}

/**
 * Сколько откладывать в месяц (минорные, валюта цели), чтобы успеть к
 * targetDate. Остаток делится на число ПОЛНЫХ месяцев до даты
 * (включая текущий, минимум 1): до 30 дней → 1 месяц.
 */
export function goalMonthlyPlan(
  goal: Pick<Goal, "targetMinor" | "targetDate">,
  currentMinor: number,
  today: string,
): { perMonth: number; monthsLeft: number } | null {
  if (!goal.targetDate) return null;
  const daysLeft = diffCalendarDays(today, goal.targetDate);
  if (daysLeft < 0) return null;
  const monthsLeft = Math.max(1, Math.ceil(daysLeft / 30));
  const remaining = Math.max(0, goal.targetMinor - currentMinor);
  return { perMonth: Math.ceil(remaining / monthsLeft), monthsLeft };
}
