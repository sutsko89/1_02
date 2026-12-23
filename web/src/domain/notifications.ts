/**
 * T4.2 (v2.0.0): локальные Android-уведомления — двухканальная архитектура.
 *
 *  Канал 1 (мост, мгновенно): пороги бюджета 80% / 100% — вызывается после
 *    КАЖДОЙ мутации операции/бюджета и после pull в синке. Дедупликация по
 *    ключу `${monthKey}:${categoryId}:${80|100}` в
 *    LocalDeviceSettings.firedBudgetAlerts. При hideAmounts суммы в тексте
 *    пуше НЕ показываются (только проценты).
 *  Канал 2 (нативный WorkManager): вечернее напоминание и напоминания о
 *    регулярных платежах — по снимку ReminderState (bridge.syncReminderState).
 *
 * Все тумблеры по умолчанию ВЫКЛ; ReminderState и WidgetState — снимки
 * ЛОКАЛЬНЫЕ: в sync_outbox не кладутся, синхронизируемые записи не трогаются.
 */
import { getBridge } from "@/domain/bridge";
import { getBudgetPeriod, spentForBudget, TOTAL_BUDGET_CATEGORY_ID } from "./budgets";
import { filterTxByScope } from "./sync/scope";
import { ScopeFilter } from "@/db/schema";
import { localTodayIso } from "./format";
import { formatMoney } from "./money";
import { toRateLike } from "./rates";
import { pushWidgetState } from "./widget";
import {
  budgetsForMonth,
  listAccounts,
  listCategories,
  listExchangeRates,
  loadTxSnapshot,
  saveLocalSettings,
} from "@/db/repo";
import { getAll, loadFamilySettings, loadLocalSettings, STORE } from "@/db/db";
import { RateLike } from "./rates";
import { Budget, LocalDeviceSettings, RecurringRule } from "@/db/schema";
import { nextOccurrence } from "./recurrence";

/** Операции, нужные расчёту порогов (tombstone отфильтровывается внутри). */
export interface AlertTxLike {
  id: string;
  /** "YYYY-MM-DD" — B1 (v2.0.1): пороги считают только траты периода. */
  date: string;
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: string;
  baseCurrencyCode: string;
  exchangeRateToBase: number;
  feeMinor: number;
  categoryId: string | null;
  deletedAt: string | null;
  /** v2.1.0 (A6): долги/возвраты исключаются из порогов (spentForBudget). */
  debtId: string | null;
}

export interface BudgetAlert {
  /** Ключ дедупликации: `${monthKey}:${categoryId}:${80|100}`. */
  key: string;
  title: string;
  body: string;
  deepLink: string;
}

/** Ближайшая будущая дата правила после today (чистая копия repo.nextRecurringDate). */
function nextOccurrenceAfter(rule: RecurringRule, today: string): string | null {
  let cursor = rule.lastAppliedDate ? nextOccurrence(rule, rule.lastAppliedDate) : rule.startDate;
  let guard = 0;
  while (cursor <= today && guard < 2000) {
    cursor = nextOccurrence(rule, cursor);
    guard++;
  }
  // v2.1.0 (C20): guard исчерпан (2000 шагов), а cursor всё ещё в прошлом —
  // раньше возвращалась ПРОШЛАЯ дата (ложное «ближайшее» напоминание);
  // теперь null — правило пропускается.
  if (cursor <= today) return null;
  if (rule.endDate && cursor > rule.endDate) return null;
  while (rule.skippedDates.includes(cursor) && guard < 2000) {
    cursor = nextOccurrence(rule, cursor);
    guard++;
    if (rule.endDate && cursor > rule.endDate) return null;
  }
  if (cursor <= today) return null; // защита после цикла пропусков
  return cursor;
}

export interface ComputeBudgetAlertsInput {
  monthKey: string;
  /** Границы расчётного периода бюджета (включительно) — B1 (v2.0.1). */
  period: { from: string; to: string };
  budgets: readonly Budget[];
  txs: readonly AlertTxLike[];
  rates: readonly RateLike[];
  hideAmounts: boolean;
  firedKeys: readonly string[];
  formatMoney: (minor: number, currency: string) => string;
  categoryLabel: (categoryId: string) => string;
}

const PERCENT_WARN = 80;
const PERCENT_LIMIT = 100;

/**
 * Пороги бюджета 80%/100% (чистая функция). tombstones, transfer (кроме
 * комиссий для __total__) и долги отфильтрованы spentForBudget — та же
 * логика, что и в разделе «Бюджеты».
 */
export function computeBudgetAlerts(input: ComputeBudgetAlertsInput): BudgetAlert[] {
  const out: BudgetAlert[] = [];
  for (const budget of input.budgets) {
    if (budget.deletedAt || budget.amountMinor <= 0) continue;
    // B1 (v2.0.1): считаем траты ТОЛЬКО расчётного периода бюджета. Раньше
    // txs приходил целиком (snapshot.active за всю историю) — порог 80%/100%
    // срабатывал от расходов прошлых месяцев (ложные уведомления).
    const inPeriod = input.txs.filter(
      (t) => t.date >= input.period.from && t.date <= input.period.to,
    );
    const { spent } = spentForBudget(inPeriod, budget, input.rates);
    const ratio = spent / budget.amountMinor;
    const percent = Math.floor(ratio * 100);
    const label = budget.categoryId === TOTAL_BUDGET_CATEGORY_ID ? "Общий бюджет" : input.categoryLabel(budget.categoryId);
    const threshold = ratio >= 1 ? PERCENT_LIMIT : ratio >= 0.8 ? PERCENT_WARN : null;
    if (threshold === null) continue;
    const key = `${input.monthKey}:${budget.categoryId}:${threshold}`;
    if (input.firedKeys.includes(key)) continue;
    const rest = Math.max(0, budget.amountMinor - spent);
    out.push({
      key,
      title:
        threshold === PERCENT_LIMIT
          ? input.hideAmounts
            ? "Бюджет израсходован"
            : `Бюджет израсходован на 100% — ${label}`
          : input.hideAmounts
            ? `Бюджет ${label}: ${percent}%`
            : `Бюджет ${label}: ${percent}%`,
      body: input.hideAmounts
        ? threshold === PERCENT_LIMIT
          ? `«${label}»: лимит исчерпан на 100%`
          : `«${label}»: израсходовано ${percent}% лимита`
        : threshold === PERCENT_LIMIT
          ? `«${label}»: потрачено ${input.formatMoney(spent, budget.currency)} из ${input.formatMoney(budget.amountMinor, budget.currency)}`
          : `«${label}»: израсходовано ${percent}% · осталось ${input.formatMoney(rest, budget.currency)}`,
      deepLink: "",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// ReminderState — снимок для нативного WorkManager (T4.2 канал 2)
// ---------------------------------------------------------------------------

export interface ReminderUpcomingItem {
  ruleId: string;
  title: string;
  amountFormatted: string;
  dueDate: string;
}

export interface ReminderStateJson {
  v: 1;
  /** Дата последней активной операции ("YYYY-MM-DD") или null. */
  lastTransactionDate: string | null;
  eveningEnabled: boolean;
  eveningTime: string;
  recurringEnabled: boolean;
  recurringTime: string;
  hideAmounts: boolean;
  /** Горизонт 30 дней: будущие срабатывания АКТИВНЫХ правил (без tombstones). */
  upcomingRecurring: ReminderUpcomingItem[];
  updatedAt: string;
}

export const REMINDER_HORIZON_DAYS = 30;

export interface BuildReminderStateInput {
  local: Pick<LocalDeviceSettings, "reminderConfig" | "hideAmounts">;
  /** ВСЕ правила из store (функция сама отбрасывает tombstones и паузу). */
  rules: readonly RecurringRule[];
  lastTransactionDate: string | null;
  today: string;
  formatMoney: (minor: number, currency: string) => string;
}

function shiftDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00`);
  d.setDate(d.getDate() + days);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

/**
 * Снимок ReminderState (чистая функция): tombstones и паузированные правила
 * НЕ попадают в upcomingRecurring; при hideAmounts суммы маскируются («•••»).
 */
export function buildReminderState(input: BuildReminderStateInput): ReminderStateJson {
  const config = input.local.reminderConfig;
  const horizonEnd = shiftDaysIso(input.today, REMINDER_HORIZON_DAYS);
  const upcoming: ReminderUpcomingItem[] = [];
  for (const rule of input.rules) {
    if (rule.deletedAt || rule.isPaused) continue;
    const next = nextOccurrenceAfter(rule, input.today);
    if (!next || next > horizonEnd) continue;
    upcoming.push({
      ruleId: rule.id,
      title: rule.description || "Регулярный платёж",
      amountFormatted: input.local.hideAmounts ? "•••" : input.formatMoney(rule.amountMinor, rule.currency),
      dueDate: next,
    });
  }
  upcoming.sort((a, b) => (a.dueDate < b.dueDate ? -1 : 1));
  return {
    v: 1,
    lastTransactionDate: input.lastTransactionDate,
    eveningEnabled: config?.eveningEnabled ?? false,
    eveningTime: config?.eveningTime || "21:00",
    recurringEnabled: config?.recurringEnabled ?? false,
    recurringTime: config?.recurringTime || "10:00",
    hideAmounts: input.local.hideAmounts === true,
    upcomingRecurring: upcoming,
    updatedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Асинхронный слой: вызовы после мутаций и синк-пула (T4.2/T4.3)
// ---------------------------------------------------------------------------

function getDb(): IDBDatabase | null {
  return (globalThis as { __kaznacheiDb?: IDBDatabase }).__kaznacheiDb ?? null;
}

let passTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Сводный проход после серии мутаций (debounce 1.2 c): пороги бюджета,
 * ReminderState, WidgetState. Только в браузере — на нативном мосте.
 */
export function scheduleNotificationsPass(): void {
  if (typeof window === "undefined") return;
  if (passTimer) clearTimeout(passTimer);
  passTimer = setTimeout(() => {
    passTimer = null;
    void runNotificationsPass();
  }, 1200);
}

export async function runNotificationsPass(): Promise<void> {
  try {
    await checkBudgetAlerts();
  } catch {
    // уведомления не могут ломать данные
  }
  try {
    await pushReminderState();
  } catch {
    // нативный WorkManager не критичен
  }
  try {
    await pushWidgetState();
  } catch {
    // виджет не критичен
  }
}

/** Мутация операции/бюджета (repo.ts) или синк-пул — вызвать после записи. */
export function notifyAfterDataChange(): void {
  scheduleNotificationsPass();
}

/**
 * Пороги бюджета 80%/100%: после мутаций и синка. Ключи
 * `${monthKey}:${categoryId}:${80|100}` в firedBudgetAlerts дедуплицируют
 * пуши (каждый порог — не более 1 раза за период на бюджет).
 */
export async function checkBudgetAlerts(): Promise<number> {
  const bridge = getBridge();
  if (!bridge || typeof bridge.showLocalNotification !== "function") return 0;
  const db = getDb();
  if (!db) return 0;
  const [fs, local] = await Promise.all([loadFamilySettings(db), loadLocalSettings(db)]);
  if (local.reminderConfig?.budgetAlertsEnabled !== true) return 0;
  const today = localTodayIso();
  const period = getBudgetPeriod(today, fs.budgetPeriodStartDay);
  const [budgets, snapshot, rateList, accs, cats] = await Promise.all([
    budgetsForMonth(period.monthKey),
    loadTxSnapshot(),
    listExchangeRates(),
    listAccounts(),
    listCategories({ activeOnly: false }),
  ]);
  if (budgets.length === 0) return 0;
  const rates = rateList.map(toRateLike);
  // Единый ScopeFilter — тот же дефолт, что в разделе «Бюджеты» (T2.4).
  const scope = (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine";
  const txs =
    scope !== "all_family"
      ? filterTxByScope(snapshot.active, accs, local.currentMemberId, scope)
      : snapshot.active;
  const labels = new Map(cats.map((c) => [c.id, c.name]));
  const alerts = computeBudgetAlerts({
    monthKey: period.monthKey,
    // B1 (v2.0.1): период передаётся явно — computeBudgetAlerts отсекает
    // траты вне расчётного периода (исторический snapshot.active).
    period: { from: period.from, to: period.to },
    budgets,
    txs,
    rates,
    hideAmounts: local.hideAmounts === true,
    firedKeys: local.firedBudgetAlerts ?? [],
    formatMoney: (minor, currency) => formatMoney(minor, currency, "ru-RU"),
    categoryLabel: (id) => labels.get(id) ?? id,
  });
  if (alerts.length === 0) return 0;
  const fired = new Set(local.firedBudgetAlerts ?? []);
  let shown = 0;
  for (const alert of alerts) {
    if (fired.has(alert.key)) continue;
    try {
      bridge.showLocalNotification(alert.title, alert.body, alert.deepLink);
    } catch {
      // мост недоступен — ключ всё равно фиксируем, чтобы не спамить при каждом проходе
    }
    fired.add(alert.key);
    shown++;
  }
  await saveLocalSettings({ firedBudgetAlerts: [...fired].slice(-300) });
  return shown;
}

/**
 * ReminderState → нативный WorkManager: вечернее напоминание, напоминания о
 * регулярных платежах (горизонт 30 дней). При выключенных тумблерах нативная
 * сторона отменяет задачи. Строго локально, в sync_outbox не кладётся.
 */
export async function pushReminderState(): Promise<boolean> {
  const bridge = getBridge();
  if (!bridge || typeof bridge.syncReminderState !== "function") return false;
  const db = getDb();
  if (!db) return false;
  const [local, rules, snapshot] = await Promise.all([
    loadLocalSettings(db),
    getAll<RecurringRule>(db, STORE.recurringRules),
    loadTxSnapshot(),
  ]);
  const lastDate = snapshot.active.reduce<string | null>(
    (acc, t) => (!acc || t.date > acc ? t.date : acc),
    null,
  );
  const state = buildReminderState({
    local,
    rules,
    lastTransactionDate: lastDate,
    today: localTodayIso(),
    formatMoney: (minor, currency) => formatMoney(minor, currency, "ru-RU"),
  });
  try {
    bridge.syncReminderState(JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}
