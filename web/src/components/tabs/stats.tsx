"use client";

/**
 * Вкладка «Аналитика» (T3.3): подвкладки «Статистика» и «Календарь» (T3.2).
 *
 * Статистика: периоды Неделя / Расчётный месяц / Квартал / Год / Свой,
 * фильтры ScopeFilter + Счёт + Автор + Тег; donut-диаграмма с суммой в
 * центре и drill-down (тап по сегменту/строке → «Операции» с предвыставленными
 * фильтрами периода/типа/категории); сравнение с предыдущим периодом;
 * столбчатый график «Доходы vs Расходы» за 6/12 месяцев с линией чистого
 * остатка; топ-5 крупных трат; разрез по тегам.
 *
 * Инварианты (см. domain/analytics.ts): сумма сегментов === расходу периода
 * (включая «Комиссии переводов», без transfer/debt/deletedAt); операции с
 * debtId !== null вынесены отдельной строкой «Долги/возвраты»; операции с
 * другой baseCurrencyCode пересчитаны по текущему курсу (с пометкой).
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Select } from "@/components/ui";
import { EnrichedTx, Account, Member, Tag } from "@/types-ui";
import { ScopeFilter } from "@/db/schema";
import { fmtMoney } from "@/domain/preferences";
import { CHART_COLORS, localIso, monthLabel, todayIso } from "@/domain/format";
import {
  ANALYTICS_PERIOD_LABELS,
  analyticsRange,
  analyticsTotals,
  compareWithPrevious,
  expenseSegments,
  monthlyBars,
  spendByTags,
  topSpends,
  type AnalyticsPeriod,
} from "@/domain/analytics";
import { TRANSFER_FEE_CATEGORY_ID } from "@/domain/balance";
import { filterTxByScope } from "@/domain/sync/scope";
import { listAccounts, listMembers, listTags, listTransactions, listCategories, listExchangeRates } from "@/db/repo";
import { loadFamilySettings, loadLocalSettings } from "@/db/db";
import { CalendarTab } from "./calendar-tab";
import { useTabDataReload } from "./use-tab-reload";

export interface AnalyticsDrillFilter {
  dateFrom?: string;
  dateTo?: string;
  type?: "income" | "expense" | "transfer";
  categoryId?: string;
  /** Drill-down «По тегам» (v1.8.1, T3.3.5). */
  tagId?: string;
  debtOnly?: boolean;
  nonce: number;
}

const SCOPE_OPTIONS: Array<{ value: ScopeFilter; label: string }> = [
  { value: "shared_and_mine", label: "Общие и мои" },
  { value: "shared_only", label: "Только общие" },
  { value: "all_family", label: "Вся семья" },
  { value: "mine_only", label: "Только мои" },
];

type SubTab = "stats" | "calendar";

export function AnalyticsTab({
  onDrill,
  active = true,
}: {
  /** Зарезервировано: маскировка выполняется глобально в fmtMoney (preferences.ts). */
  hideAmounts?: boolean;
  onDrill?: (filter: AnalyticsDrillFilter) => void;
  /** v2.0.0 (B0.2): keep-alive — true только когда вкладка «Аналитика» видима. */
  active?: boolean;
}): ReactNode {
  const [subTab, setSubTab] = useState<SubTab>("stats");
  return (
    <div className="mx-auto max-w-md px-4 py-4 lg:max-w-5xl">
      <div className="mb-3 grid grid-cols-2 gap-2 rounded-xl bg-surface p-1 shadow-sm">
        {(
          [
            { key: "stats", label: "📊 Статистика" },
            { key: "calendar", label: "📅 Календарь" },
          ] as Array<{ key: SubTab; label: string }>
        ).map((t) => (
          <button
            key={t.key}
            onClick={() => setSubTab(t.key)}
            className={`rounded-lg py-2 text-sm font-medium transition ${subTab === t.key ? "bg-emerald-600 text-white" : "text-muted active:bg-surface-2"}`}
          >
            {t.label}
          </button>
        ))}
      </div>
      {subTab === "stats"
        ? <StatisticsSection onDrill={onDrill} active={active && subTab === "stats"} />
        : <CalendarTab active={active && subTab === "calendar"} />}
    </div>
  );
}

function StatisticsSection({
  onDrill,
  active,
}: {
  onDrill?: (filter: AnalyticsDrillFilter) => void;
  active: boolean;
}): ReactNode {
  const [period, setPeriod] = useState<AnalyticsPeriod>("budgetMonth");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [scope, setScope] = useState<ScopeFilter | "">("");
  const [accountFilter, setAccountFilter] = useState("all");
  const [authorFilter, setAuthorFilter] = useState("all");
  const [tagFilter, setTagFilter] = useState("all");
  const [months, setMonths] = useState<6 | 12>(6);

  const [loading, setLoading] = useState(true);
  const [txs, setTxs] = useState<EnrichedTx[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [startDay, setStartDay] = useState(1);
  const [currentMemberId, setCurrentMemberId] = useState("");
  const [catLabels, setCatLabels] = useState<Map<string, string>>(new Map());
  const [rates, setRates] = useState<Awaited<ReturnType<typeof listExchangeRates>>>([]);

  const load = useCallback(async () => {
    const db = getDb();
    const [fs, local, txList, accs, membersList, tagList, cats, rateList] = await Promise.all([
      loadFamilySettings(db),
      loadLocalSettings(db),
      listTransactions({}),
      listAccounts(),
      listMembers(),
      listTags(),
      listCategories({ activeOnly: false }),
      listExchangeRates(),
    ]);
    setStartDay(fs.budgetPeriodStartDay);
    setBaseCurrency(fs.baseCurrency || "RUB");
    setCurrentMemberId(local.currentMemberId);
    setScope((prev) => prev || ((fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine"));
    setAccounts(accs);
    setMembers(membersList);
    setTags(tagList);
    setCatLabels(new Map(cats.map((c) => [c.id, c.name])));
    setRates(rateList);
    setTxs(txList);
    setLoading(false);
  }, []);

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  // v2.0.0 (B0.2): скрытая вкладка не перезагружается — dirtyRef до показа.
  useTabDataReload(active, load);

  const range = useMemo(() => analyticsRange(period, todayIso(), startDay, { from: customFrom, to: customTo }), [period, startDay, customFrom, customTo]);

  const inRange = useCallback((t: EnrichedTx, from: string, to: string) => t.date >= from && t.date <= to, []);

  // Фильтры: ScopeFilter + счёт + автор + тег, затем периоды.
  const filteredAll = useMemo(() => {
    let out = txs;
    if (scope !== "" && scope !== "all_family") out = filterTxByScope(out, accounts, currentMemberId, scope);
    if (accountFilter !== "all") out = out.filter((t) => t.accountId === accountFilter || t.toAccountId === accountFilter);
    if (authorFilter !== "all") out = out.filter((t) => t.authorId === authorFilter);
    if (tagFilter !== "all") out = out.filter((t) => t.tagIds.includes(tagFilter));
    return out;
  }, [txs, accounts, currentMemberId, scope, accountFilter, authorFilter, tagFilter]);

  const currentTxs = useMemo(() => filteredAll.filter((t) => inRange(t, range.from, range.to)), [filteredAll, range, inRange]);
  const previousTxs = useMemo(() => filteredAll.filter((t) => inRange(t, range.prevFrom, range.prevTo)), [filteredAll, range, inRange]);

  const totals = useMemo(() => analyticsTotals(currentTxs, baseCurrency, rates), [currentTxs, baseCurrency, rates]);
  const donut = useMemo(() => expenseSegments(currentTxs, baseCurrency, rates, catLabels), [currentTxs, baseCurrency, rates, catLabels]);
  const comparison = useMemo(() => compareWithPrevious(currentTxs, previousTxs, baseCurrency, rates, catLabels), [currentTxs, previousTxs, baseCurrency, rates, catLabels]);
  const bars = useMemo(() => monthlyBars(filteredAll, months, todayIso(), baseCurrency, rates, monthLabel), [filteredAll, months, baseCurrency, rates]);
  const top = useMemo(() => topSpends(currentTxs, baseCurrency, rates, catLabels, 5), [currentTxs, baseCurrency, rates, catLabels]);
  const tagSlices = useMemo(() => spendByTags(currentTxs, baseCurrency, rates, new Map(tags.map((t) => [t.id, `#${t.name}`]))), [currentTxs, baseCurrency, rates, tags]);

  const hasCrossBase = useMemo(() => currentTxs.some((t) => !t.deletedAt && t.baseCurrencyCode !== baseCurrency), [currentTxs, baseCurrency]);

  // Donut geometry
  const circumference = 2 * Math.PI * 52;
  const arcs = useMemo(() => {
    let acc = 0;
    return donut.segments.map((s, i) => {
      const len = (donut.total > 0 ? s.amountMinor / donut.total : 0) * circumference;
      const arc = { ...s, idx: i, color: s.isSystem ? "#F9A825" : CHART_COLORS[i % CHART_COLORS.length], len, offset: acc };
      acc += len;
      return arc;
    });
  }, [donut, circumference]);
  const maxBar = Math.max(1, ...bars.map((b) => Math.max(b.income, b.expense)));

  const chipBase = "shrink-0 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition";
  const chipOff = `${chipBase} bg-surface-2 text-muted active:bg-surface-3`;
  const chipOn = `${chipBase} bg-emerald-600 text-white`;

  function drill(seg: { key: string; isSystem?: boolean }): void {
    if (!onDrill) return;
    const isFee = seg.key === TRANSFER_FEE_CATEGORY_ID;
    onDrill({
      dateFrom: range.from,
      dateTo: range.to,
      type: isFee ? "transfer" : "expense",
      categoryId: isFee || seg.key === "__uncategorized__" ? undefined : seg.key,
      nonce: Date.now(),
    });
  }

  if (loading) {
    return <p className="py-10 text-center text-sm text-faint">Загрузка…</p>;
  }

  return (
    <div className="space-y-3">
      {/* Периоды (T3.3.1) */}
      <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
        {(Object.keys(ANALYTICS_PERIOD_LABELS) as AnalyticsPeriod[]).map((p) => (
          <button
            key={p}
            onClick={() => {
              setPeriod(p);
              if (p === "custom" && !customFrom) {
                const now = new Date();
                setCustomFrom(localIso(new Date(now.getFullYear(), now.getMonth(), 1)));
                setCustomTo(localIso(now));
              }
            }}
            className={period === p ? chipOn : chipOff}
          >
            {ANALYTICS_PERIOD_LABELS[p]}
          </button>
        ))}
      </div>
      {period === "custom" && (
        <div className="flex gap-2">
          <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="flex-1 rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
          <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="flex-1 rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        </div>
      )}

      {/* ScopeFilter (единый, T2.4/T3.3) */}
      <div className="no-scrollbar flex gap-2 overflow-x-auto pb-1">
        {SCOPE_OPTIONS.map((s) => (
          <button key={s.value} onClick={() => setScope(s.value)} className={scope === s.value ? chipOn : chipOff}>
            {s.label}
          </button>
        ))}
      </div>

      {/* Фильтры: Счёт / Автор / Тег (T3.3.1) */}
      <div className="space-y-2 rounded-xl bg-surface p-3 shadow-sm">
        <div className="flex gap-2">
          <Select
            value={accountFilter}
            onChange={setAccountFilter}
            className="flex-1"
            options={[{ value: "all", label: "Все счета" }, ...accounts.map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))]}
          />
          <Select
            value={authorFilter}
            onChange={setAuthorFilter}
            className="flex-1"
            options={[{ value: "all", label: "Все авторы" }, ...members.map((m) => ({ value: m.id, label: m.name }))]}
          />
        </div>
        <Select value={tagFilter} onChange={setTagFilter} options={[{ value: "all", label: "Все теги" }, ...tags.map((t) => ({ value: t.id, label: `#${t.name}` }))]} />
      </div>

      <div className="lg:grid lg:grid-cols-2 lg:gap-4">
        <div className="space-y-3">
          {/* Итоги периода */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">

            <div className="grid grid-cols-2 gap-3">
              <div>
                <p className="text-xs text-muted">Доходы</p>
                <p className="text-base font-semibold tabular-nums text-emerald-600">{fmtMoney(totals.income, baseCurrency)}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Расходы</p>
                <p className="text-base font-semibold tabular-nums text-red-500">{fmtMoney(totals.expenseTotal, baseCurrency)}</p>
                {totals.fees > 0 && <p className="text-[10px] text-muted">вкл. комиссии {fmtMoney(totals.fees, baseCurrency)}</p>}
              </div>
              <button
                className="text-left"
                onClick={() =>
                  onDrill?.({
                    dateFrom: range.from,
                    dateTo: range.to,
                    debtOnly: true,
                    nonce: Date.now(),
                  })
                }
                title="Показать операции долгов/возвратов"
              >
                <p className="text-xs text-muted">Долги/возвраты →</p>
                <p className="text-base font-semibold tabular-nums text-amber-600">
                  {fmtMoney(totals.debtOutflow - totals.debtInflow, baseCurrency)}
                </p>
                <p className="text-[10px] text-muted">
                  выдано {fmtMoney(totals.debtOutflow, baseCurrency)} · получено {fmtMoney(totals.debtInflow, baseCurrency)}
                </p>
              </button>
              <div>
                <p className="text-xs text-muted">Сальдо</p>
                <p className={`text-base font-semibold tabular-nums ${totals.income - totals.expenseTotal >= 0 ? "text-main" : "text-red-600"}`}>
                  {fmtMoney(totals.income - totals.expenseTotal, baseCurrency)}
                </p>
              </div>
            </div>
            {hasCrossBase && (
              <p className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">
                ⚠️ Часть операций этого периода в другой базовой валюте — пересчитано по текущему курсу{totals.skippedWithoutRate > 0 ? `, ${totals.skippedWithoutRate} без курса пропущено` : ""}
              </p>
            )}
          </div>

          {/* Donut с суммой в центре + drill-down (T3.3.2) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-3 text-sm font-semibold text-main">Расходы по категориям</h3>
            {donut.total === 0 ? (
              <p className="py-6 text-center text-sm text-faint">Нет расходов за период</p>
            ) : (
              <div className="flex items-center gap-4">
                <svg width="130" height="130" viewBox="0 0 130 130" className="shrink-0">
                  <g transform="rotate(-90 65 65)">
                    <circle cx="65" cy="65" r="52" fill="none" stroke="var(--surface-2)" strokeWidth="16" />
                    {arcs.map((a) => (
                      <circle
                        key={a.key}
                        cx="65"
                        cy="65"
                        r="52"
                        fill="none"
                        stroke={a.color}
                        strokeWidth="16"
                        strokeDasharray={`${a.len} ${circumference - a.len}`}
                        strokeDashoffset={-a.offset}
                        className="cursor-pointer"
                        onClick={() => drill(a)}
                      >
                        <title>{`${a.label}: ${fmtMoney(a.amountMinor, baseCurrency)}`}</title>
                      </circle>
                    ))}
                  </g>
                  <text x="65" y="60" textAnchor="middle" className="fill-muted" fontSize="9">
                    Всего
                  </text>
                  <text x="65" y="75" textAnchor="middle" className="fill-current text-main" fontSize="12" fontWeight="700">
                    {fmtMoney(donut.total, baseCurrency)}
                  </text>
                </svg>
                <div className="min-w-0 flex-1 space-y-1.5">
                  {arcs.map((a) => (
                    <button
                      key={a.key}
                      onClick={() => drill(a)}
                      className="flex w-full items-center gap-2 rounded px-1 py-0.5 text-left text-xs active:bg-surface-2"
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: a.color }} />
                      <span className="min-w-0 flex-1 truncate text-main">{a.label}</span>
                      <span className="shrink-0 tabular-nums text-muted">
                        {donut.total > 0 ? `${Math.round((a.amountMinor / donut.total) * 100)}%` : "0%"}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <p className="mt-2 text-[11px] text-faint">Сумма сегментов всегда равна общему расходу периода. Тап по сегменту — все операции этой категории.</p>
          </div>

          {/* Сравнение с предыдущим периодом (T3.3.3) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-2 text-sm font-semibold text-main">Сравнение с предыдущим периодом</h3>
            <p className="mb-2 text-[11px] text-muted">
              {range.from.slice(8, 10)}.{range.from.slice(5, 7)} – {range.to.slice(8, 10)}.{range.to.slice(5, 7)} против {range.prevFrom.slice(8, 10)}.{range.prevFrom.slice(5, 7)} – {range.prevTo.slice(8, 10)}.{range.prevTo.slice(5, 7)}
            </p>
            {comparison.length === 0 ? (
              <p className="py-3 text-center text-xs text-faint">Нет данных для сравнения</p>
            ) : (
              <div className="space-y-1.5">
                {comparison.slice(0, 6).map((c) => (
                  <div key={c.key} className="flex items-center justify-between text-xs">
                    <span className="min-w-0 truncate text-main">{c.label}</span>
                    <span className="shrink-0 tabular-nums">
                      <span className="text-muted">{fmtMoney(c.current, baseCurrency)}</span>
                      {c.percent !== null && (
                        <span className={`ml-2 font-semibold ${c.percent > 0 ? "text-red-500" : "text-emerald-600"}`}>
                          {c.percent > 0 ? "+" : ""}
                          {c.percent.toFixed(0)}%
                        </span>
                      )}
                      {c.percent === null && <span className="ml-2 text-faint">новое</span>}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div className="mt-3 space-y-3 lg:mt-0">
          {/* Доходы vs Расходы за 6/12 месяцев + линия чистого остатка (T3.3.4) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-main">Доходы vs Расходы</h3>
              <div className="flex gap-1">
                {([6, 12] as Array<6 | 12>).map((m) => (
                  <button key={m} onClick={() => setMonths(m)} className={months === m ? chipOn : chipOff}>
                    {m} мес
                  </button>
                ))}
              </div>
            </div>
            {bars.every((b) => b.income === 0 && b.expense === 0) ? (
              <p className="py-6 text-center text-sm text-faint">Нет операций за выбранные месяцы</p>
            ) : (
              <>
                <div className="relative h-36">
                  {/* Линия чистого остатка поверх столбцов */}
                  <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <polyline
                      points={bars
                        .map((b, i) => {
                          const x = bars.length > 1 ? (i / (bars.length - 1)) * 100 : 50;
                          const y = 100 - Math.min(100, Math.max(0, ((b.net + maxBar) / (2 * maxBar)) * 100));
                          return `${x},${y}`;
                        })
                        .join(" ")}
                      fill="none"
                      stroke="#6366F1"
                      strokeWidth="1.5"
                      vectorEffect="non-scaling-stroke"
                    />
                  </svg>
                  <div className="flex h-full items-end justify-between gap-1">
                    {bars.map((b) => (
                      <div key={b.key} className="flex h-full min-w-0 flex-1 flex-col justify-end gap-0.5">
                        <div className="flex h-full items-end justify-center gap-0.5">
                          <div
                            className="w-2 rounded-t bg-emerald-500"
                            style={{ height: `${Math.max(0, (b.income / maxBar) * 100)}%` }}
                            title={`Доход: ${fmtMoney(b.income, baseCurrency)}`}
                          />
                          <div
                            className="w-2 rounded-t bg-red-400"
                            style={{ height: `${Math.max(0, (b.expense / maxBar) * 100)}%` }}
                            title={`Расход: ${fmtMoney(b.expense, baseCurrency)}`}
                          />
                        </div>
                        <span className="text-center text-[9px] text-muted">{b.label}</span>
                      </div>
                    ))}
                  </div>
                </div>
                <div className="mt-2 flex items-center justify-center gap-4 text-[11px] text-muted">
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-emerald-500" /> Доходы</span>
                  <span className="flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-red-400" /> Расходы</span>
                  <span className="flex items-center gap-1"><span className="h-0.5 w-4 bg-indigo-500" /> Чистый остаток</span>
                </div>
              </>
            )}
          </div>

          {/* Топ-5 крупных трат (T3.3.5) */}
          <div className="rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-2 text-sm font-semibold text-main">Топ-5 крупных трат</h3>
            {top.length === 0 ? (
              <p className="py-3 text-center text-xs text-faint">Нет трат за период</p>
            ) : (
              <div className="space-y-1.5">
                {top.map((s, i) => (
                  <button
                    key={s.txId}
                    onClick={() =>
                      onDrill?.({
                        dateFrom: range.from,
                        dateTo: range.to,
                        type: "expense",
                        nonce: Date.now(),
                      })
                    }
                    className="flex w-full items-center justify-between rounded px-1 py-1 text-xs active:bg-surface-2"
                  >
                    <span className="min-w-0 truncate text-main">{i + 1}. {s.label}</span>
                    <span className="shrink-0 tabular-nums text-muted">{s.date.slice(8, 10)}.{s.date.slice(5, 7)} · <span className="font-semibold text-main">{fmtMoney(s.amountMinor, baseCurrency)}</span></span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Разрез по тегам (T3.3.5) */}
          {tagSlices.length > 0 && (
            <div className="rounded-xl bg-surface p-4 shadow-sm">
              <h3 className="mb-2 text-sm font-semibold text-main">По тегам</h3>
              <div className="space-y-1.5">
                {tagSlices.slice(0, 8).map((t) => (
                  <button
                    key={t.tagId}
                    onClick={() =>
                      // v1.8.1 (T3.3.5): передаём tagId — «Операции» открываются
                      // с предвыставленным фильтром по этому тегу.
                      onDrill?.({ dateFrom: range.from, dateTo: range.to, type: "expense", tagId: t.tagId, nonce: Date.now() })
                    }
                    className="flex w-full items-center justify-between rounded px-1 py-0.5 text-xs active:bg-surface-2"
                  >
                    <span className="min-w-0 truncate text-main">{t.label}</span>
                    <span className="shrink-0 tabular-nums font-semibold text-main">{fmtMoney(t.amountMinor, baseCurrency)}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <p className="pb-2 text-center text-[11px] text-faint">
            Все суммы в {baseCurrency}. Переводы не считаются доходами/расходами; комиссии переводов входят в расходы отдельной строкой. Долги и возвраты показаны отдельно.
          </p>
        </div>
      </div>
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
