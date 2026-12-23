"use client";

/**
 * Главный экран «Обзор» (T3.1): карточка общего баланса с «Скрыть суммы» и
 * единым ScopeFilter, виджет «Свободно до зарплаты» (чистая логика
 * domain/overview.ts), карусель счетов, ближайшие платежи (7 дней, до 3),
 * последние 5 операций с бейджем автора и переходом на «Операции».
 * v1.8.0: все суммы через fmtMoney (маскировка hideAmounts), tabular-nums,
 * адаптив 2 колонки на >= 1024px (T3.7).
 */
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTabDataReload } from "./use-tab-reload";
import { EnrichedTx, ExchangeRate, Member } from "@/types-ui";
import { ScopeFilter } from "@/db/schema";
import { fmtMoney } from "@/domain/preferences";
import { dayLabel, localTodayIso } from "@/domain/format";
import { freeToSpend, type FreeToSpendResult } from "@/domain/overview";
import { getBudgetPeriod } from "@/domain/budgets";
import { pickRate, toRateLike } from "@/domain/rates";
import { isAccountVisible } from "@/domain/sync/scope";
import { Account } from "@/db/schema";
import {
  balancesForAccounts,
  listAccounts,
  listAllTransactionIds,
  listExchangeRates,
  listMembers,
  listRecurringRules,
  listTransactions,
  loadTxSnapshot,
  nextRecurringDate,
  budgetsForMonth,
} from "@/db/repo";
import { loadFamilySettings, loadLocalSettings } from "@/db/db";

const SCOPE_OPTIONS: Array<{ value: ScopeFilter; short: string; hint: string }> = [
  { value: "shared_and_mine", short: "Общие и мои", hint: "общие счета и мои" },
  { value: "shared_only", short: "Общие", hint: "только общие счета" },
  { value: "all_family", short: "Семья", hint: "вся семья, включая личные" },
  { value: "mine_only", short: "Мои", hint: "только мои счета" },
];

export function OverviewTab({
  hideAmounts,
  onToggleHideAmounts,
  onNavigate,
  active,
}: {
  hideAmounts: boolean;
  onToggleHideAmounts: () => void;
  onNavigate: (tab: "operations") => void;
  /** v2.0.0 (B0.2): вкладка смонтирована постоянно — true только когда видима. */
  active: boolean;
}): ReactNode {
  const [loading, setLoading] = useState(true);
  const [scope, setScope] = useState<ScopeFilter | "">("");
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [currentMemberId, setCurrentMemberId] = useState("");
  const [members, setMembers] = useState<Member[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [rates, setRates] = useState<ExchangeRate[]>([]);
  const [txs, setTxs] = useState<EnrichedTx[]>([]);
  const [overview, setOverview] = useState<FreeToSpendResult | null>(null);
  const [upcoming, setUpcoming] = useState<Array<{ ruleId: string; date: string; description: string; amountMinor: number; currency: string; type: string }>>([]);

  // v2.0.0 (B0.2): scope живёт в ref — setScope при первом открытии больше
  // НЕ перезапускает полный проход по БД (раньше был двойной load: mount +
  // смена scope-зависимости). Один getAll транзакций (кэш снимка) на весь load.
  const scopeRef = useRef<ScopeFilter | "">("");
  const load = useCallback(async (scopeOverride?: ScopeFilter | "") => {
    const db = getDb();
    const [fs, local, accs, snapshot, rules, rateList, membersList] = await Promise.all([
      loadFamilySettings(db),
      loadLocalSettings(db),
      listAccounts(),
      loadTxSnapshot(),
      listRecurringRules(true),
      listExchangeRates(),
      listMembers(),
    ]);
    const effScope = (scopeOverride ?? scopeRef.current) || ((fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine");
    scopeRef.current = effScope;
    const txList = await listTransactions({}, snapshot);
    const allTxIds = await listAllTransactionIds(snapshot);
    const today = localTodayIso();
    const balancesMap = await balancesForAccounts(accs, snapshot);
    // v1.8.1 (P0.2): monthKey РАСЧЁТНОГО периода (от дня зарплаты), а не
    // календарного месяца — иначе при зарплате > 1-го числа в начале месяца
    // бюджеты не находятся и виджет молча уходит в fallback по счетам.
    const monthKey = getBudgetPeriod(today, fs.budgetPeriodStartDay).monthKey;
    const budgets = await budgetsForMonth(monthKey);

    setAccounts(accs);
    setBalances(balancesMap);
    setRates(rateList);
    setTxs(txList);
    setBaseCurrency(fs.baseCurrency || "RUB");
    setCurrentMemberId(local.currentMemberId);
    setMembers(membersList);
    setScope(effScope);

    // Виджет «Свободно до зарплаты» (T3.1.2) — чистая функция; ScopeFilter
    // тот же, что выбран на карточке баланса.
    setOverview(
      freeToSpend({
        today,
        settings: { budgetPeriodStartDay: fs.budgetPeriodStartDay, baseCurrency: fs.baseCurrency || "RUB" },
        budgets,
        transactions: txList,
        allTransactionIds: allTxIds, // v1.8.1 (P1.4): прогноз без воскрешения удалённых автоплатежей
        rules,
        accounts: accs,
        balances: balancesMap,
        rates: rateList.map(toRateLike),
        scope: effScope,
        currentMemberId: local.currentMemberId,
      }),
    );

    // Ближайшие платежи (до 3 в горизонте 7 дней).
    const horizon = new Date(`${today}T00:00:00`);
    horizon.setDate(horizon.getDate() + 7);
    const horizonIso = `${horizon.getFullYear()}-${String(horizon.getMonth() + 1).padStart(2, "0")}-${String(horizon.getDate()).padStart(2, "0")}`;
    const rows: Array<{ ruleId: string; date: string; description: string; amountMinor: number; currency: string; type: string }> = [];
    for (const rule of rules) {
      const next = await nextRecurringDate(rule, today);
      if (!next || next > horizonIso) continue;
      rows.push({ ruleId: rule.id, date: next, description: rule.description || "Платёж", amountMinor: rule.amountMinor, currency: rule.currency, type: rule.type });
    }
    rows.sort((a, b) => (a.date < b.date ? -1 : 1));
    setUpcoming(rows.slice(0, 3));
    setLoading(false);
  }, []);

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  // v2.0.0 (B0.2): скрытая вкладка не перезагружается — dirtyRef до показа.
  useTabDataReload(active, load);

  // Общий баланс: видимые ScopeFilter счета с includeInTotal, в базовой валюте.
  // v1.8.1 (P2): счёт без курса ПРОПУСКАЕТСЯ (не умножается на 1!) и
  // помечается «без курса» — иначе баланс искажается.
  const totalBalance = useMemo(() => {
    const rateLikes = rates.map(toRateLike);
    let sum = 0;
    let skipped = 0;
    for (const a of accounts) {
      if (!a.includeInTotal) continue;
      if (!isAccountVisible(a, currentMemberId, scope === "" ? "shared_and_mine" : scope)) continue;
      const rate = a.currency === baseCurrency ? 1 : pickRate(rateLikes, a.currency, baseCurrency);
      if (rate === null) {
        skipped++;
        continue;
      }
      sum += Math.round((balances.get(a.id) ?? 0) * rate);
    }
    return { sum, skipped };
  }, [accounts, balances, rates, scope, currentMemberId, baseCurrency]);

  const membersMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);

  // Последние 5 операций в выбранной области счетов.
  const recent = useMemo(() => {
    const eff = scope === "" ? "shared_and_mine" : scope;
    const mine = eff === "all_family" ? txs : txs.filter((t) => {
      const acc = accounts.find((a) => a.id === t.accountId || a.id === t.toAccountId);
      if (!acc) return false;
      if (eff === "shared_only") return acc.visibility === "shared";
      if (eff === "mine_only") return acc.ownerMemberId === currentMemberId;
      return acc.visibility === "shared" || acc.ownerMemberId === currentMemberId;
    });
    return mine.slice(0, 5);
  }, [txs, accounts, scope, currentMemberId]);

  const chipBase = "shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition";
  const chipOff = `${chipBase} bg-surface-2 text-muted active:bg-surface-3`;
  const chipOn = `${chipBase} bg-emerald-600 text-white`;

  if (loading) {
    return <p className="py-10 text-center text-sm text-faint">Загрузка…</p>;
  }

  const activeScope = SCOPE_OPTIONS.find((s) => s.value === (scope || "shared_and_mine"));

  return (
    <div className="mx-auto max-w-md px-4 py-4 lg:max-w-5xl">
      <div className="lg:grid lg:grid-cols-2 lg:gap-4">
        <div className="space-y-3">
          {/* Карточка общего баланса (T3.1.1) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <div className="mb-1 flex items-center justify-between">
              <p className="text-xs text-muted">Общий баланс</p>
              <button
                onClick={onToggleHideAmounts}
                className="shrink-0 rounded-lg bg-surface-2 px-2 py-1 text-[11px] font-medium text-muted active:bg-surface-3"
                aria-label={hideAmounts ? "Показать суммы" : "Скрыть суммы"}
              >
                {hideAmounts ? "👁 Показать" : "🙈 Скрыть"}
              </button>
            </div>
            <p className="text-3xl font-bold tabular-nums text-main">{fmtMoney(totalBalance.sum, baseCurrency)}</p>
            <p className="mt-0.5 text-[11px] text-faint">
              счета «учитывать в балансе» · {activeScope?.hint}
              {totalBalance.skipped > 0 ? ` · ${totalBalance.skipped} без курса` : ""}
            </p>
            {/* Единый переключатель ScopeFilter (T2.4/T3.1.1) */}
            <div className="no-scrollbar mt-3 flex gap-1.5 overflow-x-auto pb-1">
              {SCOPE_OPTIONS.map((s) => (
                <button key={s.value} onClick={() => void load(s.value)} className={(scope || "shared_and_mine") === s.value ? chipOn : chipOff}>
                  {s.short}
                </button>
              ))}
            </div>
          </div>

          {/* Виджет «Свободно до зарплаты» (T3.1.2) */}
          {overview && (
            <div className="rounded-xl bg-surface p-4 shadow-sm">
              <p className="text-xs text-muted">Свободно до зарплаты</p>
              <p className={`text-2xl font-bold tabular-nums ${overview.freeToSpend >= 0 ? "text-emerald-600" : "text-red-600"}`}>
                {fmtMoney(overview.freeToSpend, overview.currency)}
              </p>
              <p className="mt-0.5 text-sm text-main">
                ≈ <span className="font-semibold tabular-nums">{fmtMoney(overview.safePerDay, overview.currency)}</span> в день
              </p>
              <p className="mt-1 text-[11px] text-faint">
                {overview.label}
                {overview.skippedWithoutRate > 0 ? ` · ${overview.skippedWithoutRate} без курса` : ""}
              </p>
            </div>
          )}

          {/* Карусель счетов (T3.1.3) — только счета видимые в текущем ScopeFilter */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <p className="mb-2 text-sm font-semibold text-main">Счета</p>
            {(() => {
              const eff = scope === "" ? "shared_and_mine" : scope;
              const visibleAccounts = accounts.filter((a) => isAccountVisible(a, currentMemberId, eff));
              if (visibleAccounts.length === 0) {
                return <p className="py-4 text-center text-sm text-faint">Счетов ещё нет — добавьте первый в разделе «Операции» → «+ Счёт»</p>;
              }
              return (
                <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
                  {visibleAccounts.map((a) => (
                    <div key={a.id} className="min-w-[130px] shrink-0 rounded-lg bg-surface-2 p-2.5">
                      <p className="truncate text-sm text-main">{a.icon} {a.name}</p>
                      <p className="text-sm font-semibold tabular-nums text-main">{fmtMoney(balances.get(a.id) ?? 0, a.currency)}</p>
                      {a.visibility === "personal" && (
                        <span className="mt-1 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:bg-amber-950/60 dark:text-amber-300">Личный</span>
                      )}
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>

          {/* Ближайшие платежи (T3.1.4) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <p className="mb-2 text-sm font-semibold text-main">Ближайшие платежи</p>
            {upcoming.length === 0 ? (
              <p className="py-2 text-center text-xs text-faint">Нет регулярных платежей в ближайшие 7 дней</p>
            ) : (
              <div className="space-y-2">
                {upcoming.map((u) => (
                  <div key={u.ruleId} className="flex items-center justify-between text-sm">
                    <div className="min-w-0">
                      <p className="truncate text-main">{u.description}</p>
                      <p className="text-xs text-muted">
                        {dayLabel(u.date)} · {u.type === "income" ? "доход" : u.type === "transfer" ? "перевод" : "расход"}
                      </p>
                    </div>
                    <p className={`shrink-0 font-semibold tabular-nums ${u.type === "income" ? "text-emerald-600" : "text-red-500"}`}>
                      {u.type === "income" ? "+" : u.type === "expense" ? "−" : ""}
                      {fmtMoney(u.amountMinor, u.currency)}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Последние 5 операций (T3.1.5) */}
        <div className="mt-3 rounded-xl bg-surface p-4 shadow-sm lg:mt-0">
          <div className="mb-2 flex items-center justify-between">
            <p className="text-sm font-semibold text-main">Последние операции</p>
            <button onClick={() => onNavigate("operations")} className="text-xs font-medium text-emerald-600">
              Все →
            </button>
          </div>
          {recent.length === 0 ? (
            <p className="py-8 text-center text-sm text-faint">Операций ещё нет. Добавьте первую кнопкой «+»</p>
          ) : (
            <div className="space-y-2">
              {recent.map((t) => {
                const author = membersMap.get(t.authorId);
                return (
                  <div key={t.id} className="flex items-center gap-3 rounded-lg bg-surface-2 px-3 py-2">
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                        t.type === "income"
                          ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                          : t.type === "expense"
                            ? "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                            : "bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                      }`}
                    >
                      {t.type === "income" ? "+" : t.type === "expense" ? "−" : "⇄"}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-main">
                        {t.type === "transfer" ? `${t.accountName || "—"} → ${t.accountToName || "—"}` : t.categoryName || "—"}
                      </p>
                      <p className="truncate text-xs text-muted">
                        {members.length > 1 && author && (
                          <span
                            className="mr-1 inline-flex h-4 w-4 translate-y-[2px] items-center justify-center rounded-full text-[9px] font-bold text-white"
                            style={{ backgroundColor: author.color }}
                            title={author.name}
                          >
                            {author.avatarInitial}
                          </span>
                        )}
                        {dayLabel(t.date)}
                        {t.description ? ` · ${t.description}` : ""}
                      </p>
                    </div>
                    <p
                      className={`shrink-0 text-sm font-semibold tabular-nums ${
                        t.type === "income" ? "text-emerald-600" : t.type === "expense" ? "text-red-500" : "text-sky-600"
                      }`}
                    >
                      {t.type === "income" ? "+" : t.type === "expense" ? "−" : ""}
                      {fmtMoney(t.amountMinor, t.currency)}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
