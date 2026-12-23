/**
 * Главный экран «Обзор» (T3.1): чистая логика виджета «Свободно до зарплаты».
 * Без БД — все данные передаются аргументами (юнит-тесты T3.1).
 *
 * Формула (ТЗ T3.1.2):
 *  - граница периода: getBudgetPeriod(today, FamilySettings.budgetPeriodStartDay) (T1.5);
 *  - daysLeft = max(1, (period.to − today) + 1) — включая сегодняшний день;
 *  - РЕЖИМ ПО УМОЛЧАНИЮ (задан бюджет __total__ или бюджеты категорий периода):
 *      totalLimit       = budget("__total__") ?? sum(categoryBudgets периода)
 *      spentSoFar       = расходы периода в валюте бюджета + sum(feeMinor),
 *                         БЕЗ transfer и БЕЗ операций с debtId !== null
 *      remainingPlanned = активные recurring expense с датой в (today..period.to],
 *                         ещё не применённые (нет rec:<ruleId>:<date>)
 *      freeToSpend      = totalLimit − spentSoFar − remainingPlanned
 *      safePerDay       = Math.floor(freeToSpend / daysLeft)
 *      подпись: «по бюджету до DD MMM (N дн.)»
 *  - FALLBACK (бюджетов на период нет): строго ликвидные счета ScopeFilter
 *      с includeInTotal === true и type in ("cash","debit") — savings, credit
 *      и debt ИСКЛЮЧЕНЫ (не завышают доступную сумму):
 *      freeToSpend      = liquidBalance − remainingPlanned
 *      safePerDay       = Math.floor(freeToSpend / daysLeft)
 *      подпись: «по картам и наличным до DD MMM (N дн.)»
 */
import { Account, Budget, RecurringRule, ScopeFilter } from "@/db/schema";
import { BudgetPeriod, TOTAL_BUDGET_CATEGORY_ID, getBudgetPeriod } from "./budgets";
import { TxLike } from "./balance";
import { RateLike, pickRate } from "./rates";
import { recurringTxId } from "@/db/ids";
import { nextOccurrence } from "./recurrence";
import { isAccountVisible } from "./sync/scope";
import { FamilySettings } from "@/db/schema";

const MS_PER_DAY = 86_400_000;

/** Календарная разница в днях: сколько дней от `fromIso` до `toIso` (to − from). */
export function diffCalendarDays(fromIso: string, toIso: string): number {
  const from = Date.parse(`${fromIso}T00:00:00Z`);
  const to = Date.parse(`${toIso}T00:00:00Z`);
  return Math.round((to - from) / MS_PER_DAY);
}

/** Дней осталось до конца периода ВКЛЮЧАЯ сегодняшний день. */
export function daysLeftInPeriod(period: BudgetPeriod, today: string): number {
  return Math.max(1, diffCalendarDays(today, period.to) + 1);
}

const RU_MONTHS_SHORT = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

/** "2026-12-31" → "31 дек" (детерминированно, без локалей — для тестов). */
export function dayMonthShort(iso: string): string {
  const day = Number(iso.slice(8, 10));
  const month = Number(iso.slice(5, 7)) - 1;
  return `${day} ${RU_MONTHS_SHORT[month] ?? ""}`.trim();
}

export interface PlannedOccurrence {
  ruleId: string;
  /** Счёт правила — для фильтра по ScopeFilter (v2.1.0 C18). */
  accountId: string | null;
  date: string;
  /** > 0 в валюте правила. */
  amountMinor: number;
  currency: string;
  type: RecurringRule["type"];
  description: string;
}

export interface PlannedRuleLike
  extends Pick<
    RecurringRule,
    "id" | "type" | "amountMinor" | "currency" | "frequency" | "interval" | "daysOfWeek" | "dayOfMonth" | "startDate" | "endDate" | "lastAppliedDate" | "skippedDates" | "isPaused" | "deletedAt" | "description" | "accountId"
  > {
  // SyncableEntity-поля используются частично; deletedAt обязателен.
}

/**
 * Активные срабатывания правил повтора в интервале (fromExclusive..toInclusive].
 * «Ещё не применённые» = нет операции с детерминированным id rec:<ruleId>:<date>
 * (в том числе tombstone — удалённый автоплатёж не считается ни применённым,
 * ни предстоящим). Прогноз БЕЗ дублей: каждая дата встречается ровно один раз.
 */
export function plannedOccurrences(
  rules: readonly PlannedRuleLike[],
  fromExclusive: string,
  toInclusive: string,
  existingTxIds: ReadonlySet<string>,
  capPerRule = 2000,
): PlannedOccurrence[] {
  const out: PlannedOccurrence[] = [];
  for (const rule of rules) {
    if (rule.deletedAt || rule.isPaused || rule.type === "transfer") continue;
    // Проверяется ТЕКУЩИЙ курсор, затем шаг к следующей дате (off-by-one
    // исправлен в v1.8.0: раньше проверялся уже продвинутый курсор —
    // в прогноз попадала первая дата ЗА границей периода).
    let cursor = rule.lastAppliedDate ? nextOccurrence(rule, rule.lastAppliedDate) : rule.startDate;
    let guard = 0;
    while (cursor <= toInclusive && guard < capPerRule) {
      guard++;
      if (rule.endDate && cursor > rule.endDate) break;
      if (
        cursor > fromExclusive &&
        !rule.skippedDates.includes(cursor) &&
        !existingTxIds.has(recurringTxId(rule.id, cursor))
      ) {
        out.push({
          ruleId: rule.id,
          accountId: rule.accountId ?? null,
          date: cursor,
          amountMinor: rule.amountMinor,
          currency: rule.currency,
          type: rule.type,
          description: rule.description,
        });
      }
      cursor = nextOccurrence(rule, cursor);
    }
  }
  out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return out;
}

export interface FreeToSpendInput {
  today: string;
  settings: Pick<FamilySettings, "budgetPeriodStartDay" | "baseCurrency">;
  /** Активные бюджеты (без tombstones), любые периоды. */
  budgets: readonly Budget[];
  /** Все операции (функция сама отбрасывает tombstones/transfer/debt). */
  transactions: readonly (TxLike & { debtId?: string | null; date: string; type: TxLike["type"] })[];
  /**
   * Полный набор id операций ВКЛЮЧАЯ tombstones (v1.8.1, P1.4): удалённый
   * автоплатёж (rec:<ruleId>:<date>) не должен «воскресать» в прогнозе.
   * Если не задан — берутся id из `transactions` (без tombstones).
   */
  allTransactionIds?: ReadonlySet<string>;
  /** Активные правила повтора (без tombstones). */
  rules: readonly PlannedRuleLike[];
  /** Активные счета (без tombstones). */
  accounts: readonly Account[];
  /** Балансы счетов в валюте счёта (accountBalance). */
  balances: ReadonlyMap<string, number>;
  rates: readonly RateLike[];
  scope: ScopeFilter;
  currentMemberId: string;
}

export interface FreeToSpendResult {
  mode: "budget" | "liquid";
  /** Валюта результата (валюта бюджета либо базовая). */
  currency: string;
  totalLimit: number;
  spentSoFar: number;
  remainingPlanned: number;
  freeToSpend: number;
  safePerDay: number;
  daysLeft: number;
  period: BudgetPeriod;
  /** «по бюджету до DD MMM (N дн.)» / «по картам и наличным до DD MMM (N дн.)». */
  label: string;
  /** Операции/счета без курса — не конвертированы (учтены нулём). */
  skippedWithoutRate: number;
}

/** Сумма в целевой валюте; null — курса нет. */
function convertTo(amountMinor: number, fromCurrency: string, toCurrency: string, rates: readonly RateLike[]): number | null {
  if (fromCurrency === toCurrency) return amountMinor;
  const rate = pickRate(rates, fromCurrency, toCurrency);
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(amountMinor * rate);
}

/**
 * Виджет «Свободно до зарплаты» (T3.1.2). Считает в валюте бюджета (режим
 * по умолчанию) или в базовой валюте (fallback по ликвидным счетам).
 */
export function freeToSpend(input: FreeToSpendInput): FreeToSpendResult {
  const { today, settings, budgets, transactions, rules, accounts, balances, rates, scope, currentMemberId } = input;
  const period = getBudgetPeriod(today, settings.budgetPeriodStartDay);
  const daysLeft = daysLeftInPeriod(period, today);

  // Прогноз: (today..period.to], не применённые. v1.8.1: id берём из полного
  // набора (с tombstones) — удалённый автоплатёж не возвращается в прогноз.
  const existingTxIds = input.allTransactionIds ?? new Set(transactions.map((t) => t.id));
  const planned = plannedOccurrences(rules, today, period.to, existingTxIds);

  // --- Режим: есть ли бюджеты на текущий период ---
  const periodBudgets = budgets.filter((b) => !b.deletedAt && b.monthKey === period.monthKey && b.amountMinor > 0);
  const totalBudget = periodBudgets.find((b) => b.categoryId === TOTAL_BUDGET_CATEGORY_ID) ?? null;
  const categoryBudgets = periodBudgets.filter((b) => b.categoryId !== TOTAL_BUDGET_CATEGORY_ID);
  const hasBudgetMode = totalBudget !== null || categoryBudgets.length > 0;

  if (hasBudgetMode) {
    const primaryBudget = totalBudget ?? categoryBudgets[0];
    const budgetCurrency = primaryBudget.currency;
    let totalLimit = 0;
    let skippedWithoutRate = 0;
    if (totalBudget) {
      totalLimit = totalBudget.amountMinor;
    } else {
      for (const b of categoryBudgets) {
        // Лимиты категории в своей валюте-снимке; приводим к валюте
        // основного бюджета (обычно та же baseCurrency-снимок).
        const converted = convertTo(b.amountMinor, b.currency, budgetCurrency, rates);
        if (converted === null) {
          // v2.1.0 (C18): бюджет без курса ПРОПУСКАЕТСЯ — раньше складывался
          // 1:1, смешивая валюты лимита и завышая «свободно до зарплаты».
          // v2.1.1: пропуск виден и в счётчике «N без курса».
          skippedWithoutRate++;
          continue;
        }
        totalLimit += converted;
      }
    }

    let spentSoFar = 0;
    for (const t of transactions) {
      if (t.deletedAt || t.type !== "expense") continue;
      if (t.debtId != null) continue; // долги/возвраты — вне обычных расходов
      if (t.date < period.from || t.date > period.to) continue;
      // Сумма в валюте tx.baseCurrencyCode, затем → валюта бюджета.
      const inTxBase = Math.round(t.amountMinor * (t.exchangeRateToBase || 1));
      const converted = convertTo(inTxBase, t.baseCurrencyCode, budgetCurrency, rates);
      if (converted === null) {
        skippedWithoutRate++;
        continue;
      }
      spentSoFar += converted;
    }
    // Комиссии переводов периода (feeMinor хранится в валюте счёта-источника;
    // exchangeRateToBase приводит к baseCurrencyCode снимка).
    for (const t of transactions) {
      if (t.deletedAt || t.type !== "transfer") continue;
      if (t.date < period.from || t.date > period.to) continue;
      const fee = t.feeMinor || 0;
      if (fee <= 0) continue;
      const inTxBase = Math.round(fee * (t.exchangeRateToBase || 1));
      const converted = convertTo(inTxBase, t.baseCurrencyCode, budgetCurrency, rates);
      if (converted === null) {
        skippedWithoutRate++;
        continue;
      }
      spentSoFar += converted;
    }

    let remainingPlanned = 0;
    for (const p of planned) {
      if (p.type !== "expense") continue;
      const converted = convertTo(p.amountMinor, p.currency, budgetCurrency, rates);
      if (converted === null) {
        skippedWithoutRate++;
        continue;
      }
      remainingPlanned += converted;
    }

    const freeToSpendValue = totalLimit - spentSoFar - remainingPlanned;
    return {
      mode: "budget",
      currency: budgetCurrency,
      totalLimit,
      spentSoFar,
      remainingPlanned,
      freeToSpend: freeToSpendValue,
      safePerDay: Math.floor(freeToSpendValue / daysLeft),
      daysLeft,
      period,
      label: `по бюджету до ${dayMonthShort(period.to)} (${daysLeft} дн.)`,
      skippedWithoutRate,
    };
  }

  // --- Fallback: строго ликвидные счета (cash/debit, includeInTotal, ScopeFilter) ---
  const baseCurrency = settings.baseCurrency;
  let liquidBalance = 0;
  let skippedWithoutRate = 0;
  for (const acc of accounts) {
    if (acc.deletedAt || acc.isArchived) continue;
    if (!acc.includeInTotal) continue;
    if (acc.type !== "cash" && acc.type !== "debit") continue; // savings/credit/debt ИСКЛЮЧЕНЫ
    if (!isAccountVisible(acc, currentMemberId, scope)) continue;
    const converted = convertTo(balances.get(acc.id) ?? 0, acc.currency, baseCurrency, rates);
    if (converted === null) {
      skippedWithoutRate++;
      continue;
    }
    liquidBalance += converted;
  }

  // v2.1.0 (C18): remainingPlanned фильтруется по ScopeFilter — счёт правила
  // должен быть видимым. Раньше вычитались и ЧУЖИЕ личные автоплатежи, хотя
  // liquidBalance считается только по видимым счетам. Неизвестный счёт
  // (не найден в списке) считается видимым.
  const accById = new Map(accounts.filter((a) => !a.deletedAt).map((a) => [a.id, a]));
  let remainingPlanned = 0;
  for (const p of planned) {
    if (p.type !== "expense") continue;
    const ruleAcc = p.accountId ? accById.get(p.accountId) : undefined;
    if (ruleAcc && !isAccountVisible(ruleAcc, currentMemberId, scope)) continue;
    const converted = convertTo(p.amountMinor, p.currency, baseCurrency, rates);
    if (converted === null) {
      skippedWithoutRate++;
      continue;
    }
    remainingPlanned += converted;
  }

  const freeToSpendValue = liquidBalance - remainingPlanned;
  return {
    mode: "liquid",
    currency: baseCurrency,
    totalLimit: liquidBalance,
    spentSoFar: 0,
    remainingPlanned,
    freeToSpend: freeToSpendValue,
    safePerDay: Math.floor(freeToSpendValue / daysLeft),
    daysLeft,
    period,
    label: `по картам и наличным до ${dayMonthShort(period.to)} (${daysLeft} дн.)`,
    skippedWithoutRate,
  };
}
