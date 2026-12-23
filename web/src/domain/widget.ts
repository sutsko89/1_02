/**
 * T4.3 (v2.0.0): состояние Android-виджета «Свободно сегодня» (4×1 / 2×2).
 * Web собирает снимок WidgetState после старта, мутаций, смены hideAmounts и
 * синка и передаёт его нативно (bridge.updateWidgetData). Нативный WorkManager
 * (~00:05 ежедневно) берёт freeToSpendMinor из снимка КАК ЕСТЬ —
 * remainingPlanned до конца периода уже вычтен в overview.freeToSpend
 * (B2 v2.0.1: без повторного вычитания) — и пересчитывает daysLeft/safePerDay.
 *
 * Все поля строго ЛОКАЛЬНЫЕ — в sync_outbox не попадают.
 */
import { BudgetPeriod } from "./budgets";
import { daysLeftInPeriod } from "./overview";
import { FreeToSpendResult, PlannedOccurrence, plannedOccurrences } from "./overview";
import { pickRate, RateLike } from "./rates";
import { PlannedRuleLike } from "./overview";

export interface WidgetScheduledItem {
  /** "YYYY-MM-DD" — дата срабатывания регулярного платежа. */
  date: string;
  /** Сумма в базовой валюте семьи (целые минорные). */
  amountMinor: number;
}

export interface WidgetStateJson {
  v: 1;
  /** Локальный день сборки снимка. */
  snapshotDate: string;
  /** Конец расчётного периода ("YYYY-MM-DD"). */
  periodEndDate: string;
  /** «Свободно до зарплаты» на момент снимка (минорные, базовая валюта). */
  freeToSpendMinor: number;
  /** Дней до конца периода включая день снимка. */
  daysLeft: number;
  /** Символ валюты для виджета (₽/$/€…). */
  currencySymbol: string;
  hideAmounts: boolean;
  /** Короткая подпись режима для одной строки виджета: «по бюджету» / «по картам» (B2 v2.0.1). */
  sourceLabel: string;
  /** Суммарно запланировано регулярных до конца периода (базовая валюта). */
  scheduledUntilPeriodEnd: number;
  /** Те же запланированные платежи по датам (для суточного пересчёта). */
  scheduled: WidgetScheduledItem[];
  updatedAt: string;
}

export function currencySymbolOf(code: string): string {
  switch (code) {
    case "RUB":
      return "₽";
    case "USD":
      return "$";
    case "EUR":
      return "€";
    case "GBP":
      return "£";
    case "JPY":
      return "¥";
    case "CNY":
      return "¥";
    case "KZT":
      return "₸";
    case "UAH":
      return "₴";
    default:
      return code;
  }
}

export interface BuildWidgetStateInput {
  today: string;
  period: BudgetPeriod;
  freeToSpend: FreeToSpendResult | null;
  hideAmounts: boolean;
  /** Активные правила повтора (без tombstones; transfer пропускается внутри). */
  rules: readonly PlannedRuleLike[];
  /** id ВСЕХ операций включая tombstones (без «воскрешения» в прогнозе). */
  allTransactionIds: ReadonlySet<string>;
  rates: readonly RateLike[];
  baseCurrency: string;
}

/** Сборка снимка WidgetState (чистая функция — юнит-тесты T4.3). */
export function buildWidgetState(input: BuildWidgetStateInput): WidgetStateJson {
  const planned = plannedOccurrences(input.rules, input.today, input.period.to, input.allTransactionIds);
  const scheduled: WidgetScheduledItem[] = [];
  let scheduledUntilPeriodEnd = 0;
  for (const item of planned) {
    if (item.type !== "expense") continue;
    const rate =
      item.currency === input.baseCurrency ? 1 : pickRate(input.rates, item.currency, input.baseCurrency);
    if (rate === null || !Number.isFinite(rate) || rate <= 0) continue; // без курса — не занижаем «свободно»
    const amountMinor = Math.round(item.amountMinor * rate);
    scheduled.push({ date: item.date, amountMinor });
    scheduledUntilPeriodEnd += amountMinor;
  }
  return {
    v: 1,
    snapshotDate: input.today,
    periodEndDate: input.period.to,
    freeToSpendMinor: input.freeToSpend ? input.freeToSpend.freeToSpend : 0,
    daysLeft: input.freeToSpend ? input.freeToSpend.daysLeft : daysLeftInPeriod(input.period, input.today),
    currencySymbol: currencySymbolOf(input.freeToSpend?.currency ?? input.baseCurrency),
    hideAmounts: input.hideAmounts,
    // B2 (v2.0.1): для виджета метка сокращается до источника — длинная
    // «по бюджету до 31 дек (12 дн.)» в maxLines="1" обрезала «≈X/день»
    // и дату обновления.
    sourceLabel: widgetSourceLabel(input.freeToSpend?.label ?? ""),
    scheduledUntilPeriodEnd,
    scheduled,
    updatedAt: new Date().toISOString(),
  };
}

/** Короткая подпись источника для строки виджета (B2 v2.0.1). */
export function widgetSourceLabel(fullLabel: string): string {
  if (fullLabel.startsWith("по бюджету")) return "по бюджету";
  if (fullLabel.startsWith("по картам")) return "по картам";
  return fullLabel;
}

// ---------------------------------------------------------------------------
// Push нативного WidgetState (после старта, мутаций, hideAmounts и синка)
// ---------------------------------------------------------------------------

import { getBridge } from "@/domain/bridge";
import { getBudgetPeriod } from "./budgets";
import { freeToSpend } from "./overview";
import { localTodayIso } from "./format";
import { toRateLike } from "./rates";
import { ScopeFilter } from "@/db/schema";
import { filterTxByScope } from "./sync/scope";
import { balancesFromTransactions, budgetsForMonth, loadTxSnapshot, listAccounts, listExchangeRates } from "@/db/repo";
import { getAll, loadFamilySettings, loadLocalSettings, STORE } from "@/db/db";

function getDb(): IDBDatabase | null {
  return (globalThis as { __kaznacheiDb?: IDBDatabase }).__kaznacheiDb ?? null;
}

/** Сборка и отправка WidgetState на нативную сторону (виджет 4×1 / 2×2). */
export async function pushWidgetState(): Promise<boolean> {
  const bridge = getBridge();
  if (!bridge || typeof bridge.updateWidgetData !== "function") return false;
  const db = getDb();
  if (!db) return false;
  const [fs, local, snapshot, accs, ruleList, rateList] = await Promise.all([
    loadFamilySettings(db),
    loadLocalSettings(db),
    loadTxSnapshot(),
    listAccounts(),
    getAll<{ deletedAt?: string | null; isPaused?: boolean }>(db, STORE.recurringRules),
    listExchangeRates(),
  ]);
  const today = localTodayIso();
  const period = getBudgetPeriod(today, fs.budgetPeriodStartDay);
  const rates = rateList.map(toRateLike);
  const scope = (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine";
  const txs =
    scope !== "all_family"
      ? filterTxByScope(snapshot.active, accs, local.currentMemberId, scope)
      : snapshot.active;
  const balances = balancesFromTransactions(accs, snapshot.all);
  const rules = ruleList.filter((r) => !r.deletedAt && !r.isPaused) as unknown as Parameters<typeof buildWidgetState>[0]["rules"];
  const free = freeToSpend({
    today,
    settings: { budgetPeriodStartDay: fs.budgetPeriodStartDay, baseCurrency: fs.baseCurrency || "RUB" },
    budgets: await budgetsForMonth(period.monthKey),
    transactions: txs,
    allTransactionIds: snapshot.allIds,
    rules,
    accounts: accs,
    balances,
    rates,
    scope,
    currentMemberId: local.currentMemberId,
  });
  const state = buildWidgetState({
    today,
    period,
    freeToSpend: free,
    hideAmounts: local.hideAmounts === true,
    rules,
    allTransactionIds: snapshot.allIds,
    rates,
    baseCurrency: fs.baseCurrency || "RUB",
  });
  try {
    bridge.updateWidgetData(JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
