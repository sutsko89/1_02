"use client";

/** Вкладка «Статистика» (реплика v1.4.0, деньги в amountMinor). */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { EnrichedTx, Account } from "@/types-ui";
import { CHART_COLORS, localIso, monthLabel, todayIso } from "@/domain/format";
import { formatMoney } from "@/domain/money";
import { expensesByCategory, totalsByType, TRANSFER_FEE_CATEGORY_ID } from "@/domain/balance";
import { filterTxByScope } from "@/domain/sync/scope";
import { ScopeFilter } from "@/db/schema";
import { listAccounts, listTransactions } from "@/db/repo";
import { loadFamilySettings, loadLocalSettings } from "@/db/db";

type StatsPeriod = "month" | "quarter" | "half" | "year" | "all";

/** Единый ScopeFilter (T2.4): те же варианты, что на «Операциях». */
const SCOPE_OPTIONS: Array<{ value: ScopeFilter; label: string }> = [
  { value: "shared_and_mine", label: "Общие и мои" },
  { value: "shared_only", label: "Только общие" },
  { value: "all_family", label: "Вся семья" },
  { value: "mine_only", label: "Только мои" },
];

const PERIOD_LABELS: Record<StatsPeriod, string> = {
  month: "Месяц",
  quarter: "Квартал",
  half: "Полгода",
  year: "Год",
  all: "Всё время",
};

function statsRange(period: StatsPeriod): { from: string; to: string } {
  const iso = localIso; // v1.6.0: локальный календарный день вместо UTC-среза
  const now = new Date();
  const from = new Date(now.getFullYear(), now.getMonth(), 1);
  if (period === "month") return { from: iso(from), to: iso(now) };
  if (period === "quarter") {
    from.setMonth(from.getMonth() - 2);
    return { from: iso(from), to: iso(now) };
  }
  if (period === "half") {
    from.setMonth(from.getMonth() - 5);
    return { from: iso(from), to: iso(now) };
  }
  if (period === "year") {
    from.setMonth(from.getMonth() - 11);
    return { from: iso(from), to: iso(now) };
  }
  return { from: "", to: "" };
}

export function StatisticsTab(): ReactNode {
  const [period, setPeriod] = useState<StatsPeriod>("month");
  const [txs, setTxs] = useState<EnrichedTx[]>([]);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [loading, setLoading] = useState(true);
  // Этап 2 (T2.4): единый ScopeFilter в аналитике.
  const [scope, setScope] = useState<ScopeFilter | "">("");
  const [accounts, setAccounts] = useState<Pick<Account, "id" | "visibility" | "ownerMemberId">[]>([]);
  const [currentMemberId, setCurrentMemberId] = useState("");

  const load = useCallback(
    async (scopeOverride?: ScopeFilter | "") => {
      setLoading(true);
      const range = statsRange(period);
      const [items, accs, local, fs] = await Promise.all([
        listTransactions({
          dateFrom: range.from || undefined,
          dateTo: range.to || undefined,
        }),
        listAccounts(),
        loadLocalSettings(loadDb()),
        loadFamilySettings(loadDb()),
      ]);
      const effScope = (scopeOverride ?? scope) as ScopeFilter | "";
      setAccounts(accs);
      setCurrentMemberId(local.currentMemberId);
      setScope((prev) => prev || (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine");
      const finalScope = effScope || (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine";
      const visible = finalScope !== "all_family" ? filterTxByScope(items, accs, local.currentMemberId, finalScope) : items;
      setTxs(visible);
      setBaseCurrency(fs.baseCurrency || "RUB");
      setLoading(false);
    },
    [period, scope],
  );

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  // v1.5.1: быстрый ввод «+» с любой вкладки — перечитываем данные по событию
  // (раньше событие kaznachei-data-changed слушала только вкладка «Операции»).
  useEffect(() => {
    const onDataChanged = () => void load().catch(() => undefined);
    window.addEventListener("kaznachei-data-changed", onDataChanged);
    return () => window.removeEventListener("kaznachei-data-changed", onDataChanged);
  }, [load]);

  const totals = useMemo(() => {
    // T1.1.2: переводы исключены; их комиссии — отдельной строкой «Комиссии
    // переводов» в составе расходов периода (expenseWithFees).
    const t = totalsByType(txs);
    return { income: t.income, expense: t.expense, fees: t.transferFees, net: t.net };
  }, [txs]);

  const expenseByCategory = useMemo(() => {
    // Разрез расходов (без transfer) + системная строка комиссий, если > 0.
    const rows = expensesByCategory(txs);
    const entries = rows.map((r) => {
      const name =
        r.categoryId === TRANSFER_FEE_CATEGORY_ID
          ? "Комиссии переводов"
          : txs.find((t) => t.categoryId === r.categoryId)?.categoryName || (r.categoryId ? "—" : "Без категории");
      return [name, r.amountMinor] as [string, number];
    });
    const merged = new Map<string, number>();
    for (const [name, value] of entries) merged.set(name, (merged.get(name) ?? 0) + value);
    const list = Array.from(merged.entries()).sort((a, b) => b[1] - a[1]);
    const total = list.reduce((acc, [, v]) => acc + v, 0);
    return { entries: list, total };
  }, [txs]);

  const incomeByCategory = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of txs) {
      if (t.type !== "income") continue;
      const name = t.categoryName || "Без категории";
      map.set(name, (map.get(name) ?? 0) + t.amountMinor);
    }
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [txs]);

  const monthlyBars = useMemo(() => {
    const now = new Date();
    const buckets: Array<{ key: string; label: string; income: number; expense: number }> = [];
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      buckets.push({ key, label: monthLabel(key), income: 0, expense: 0 });
    }
    const index = new Map(buckets.map((b) => [b.key, b]));
    for (const t of txs) {
      const b = index.get(t.date.slice(0, 7));
      if (!b) continue;
      if (t.type === "income") b.income += t.amountMinor;
      else if (t.type === "expense") b.expense += t.amountMinor;
    }
    return buckets;
  }, [txs]);

  const avgPerDay = useMemo(() => {
    const range = statsRange(period);
    const from = range.from;
    if (!from) {
      // v1.6.1 (баг v1.6.0): для period === "all" средние траты в день раньше
      // игнорировали комиссии переводов (в месячном периоде они учитывались).
      const days = Math.max(1, new Set(txs.map((t) => t.date)).size);
      return Math.round((totals.expense + totals.fees) / days);
    }
    const today = todayIso();
    const days = Math.max(
      1,
      Math.round((new Date(`${today}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000) + 1,
    );
    return Math.round((totals.expense + totals.fees) / days);
  }, [totals.expense, totals.fees, period, txs]);

  const top5 = expenseByCategory.entries.slice(0, 5);
  const restSum = expenseByCategory.entries.slice(5).reduce((acc, [, v]) => acc + v, 0);
  const segments: Array<{ name: string; value: number; color: string }> = top5.map(([name, value], i) => ({
    name,
    value,
    color: CHART_COLORS[i % CHART_COLORS.length],
  }));
  if (restSum > 0) segments.push({ name: "Остальные", value: restSum, color: "#B0BEC5" });
  const circumference = 2 * Math.PI * 52;
  let acc = 0;
  const arcs = segments.map((s) => {
    const len = (expenseByCategory.total > 0 ? s.value / expenseByCategory.total : 0) * circumference;
    const arc = { ...s, len, offset: acc };
    acc += len;
    return arc;
  });
  const maxBar = Math.max(1, ...monthlyBars.map((b) => Math.max(b.income, b.expense)));

  const chipBase = "shrink-0 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition";
  const chipOff = `${chipBase} bg-surface-2 text-muted active:bg-surface-3`;
  const chipOn = `${chipBase} bg-emerald-600 text-white`;

  return (
    <div className="mx-auto max-w-md px-4 py-4">
      <div className="no-scrollbar mb-2 flex gap-2 overflow-x-auto pb-1">
        {SCOPE_OPTIONS.map((s) => (
          <button
            key={s.value}
            onClick={() => {
              setScope(s.value);
              void load(s.value);
            }}
            className={scope === s.value ? chipOn : chipOff}
          >
            {s.label}
          </button>
        ))}
      </div>
      <div className="no-scrollbar mb-4 flex gap-2 overflow-x-auto pb-1">
        {(["month", "quarter", "half", "year", "all"] as StatsPeriod[]).map((p) => (
          <button key={p} onClick={() => setPeriod(p)} className={period === p ? chipOn : chipOff}>
            {PERIOD_LABELS[p]}
          </button>
        ))}
      </div>
      {loading ? (
        <p className="py-8 text-center text-sm text-faint">Загрузка…</p>
      ) : (
        <>
          <div className="mb-4 rounded-xl bg-surface p-4 shadow-sm">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <p className="text-xs text-muted">Доходы</p>
                <p className="text-base font-semibold text-emerald-600">{formatMoney(totals.income, baseCurrency)}</p>
              </div>
              <div>
                <p className="text-xs text-muted">Расходы</p>
                <p className="text-base font-semibold text-red-500">{formatMoney(totals.expense + totals.fees, baseCurrency)}</p>
                {totals.fees > 0 && <p className="text-[10px] text-muted">вкл. комиссии {formatMoney(totals.fees, baseCurrency)}</p>}
              </div>
              <div>
                <p className="text-xs text-muted">Сальдо</p>
                <p className={`text-base font-semibold ${totals.net >= 0 ? "text-main" : "text-red-600"}`}>
                  {formatMoney(totals.net, baseCurrency)}
                </p>
              </div>
              <div>
                <p className="text-xs text-muted">Средний расход в день</p>
                <p className="text-base font-semibold text-main">{formatMoney(avgPerDay, baseCurrency)}</p>
              </div>
            </div>
          </div>

          <div className="mb-4 rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-3 text-sm font-semibold text-main">Расходы по категориям</h3>
            {expenseByCategory.total === 0 ? (
              <p className="py-6 text-center text-sm text-faint">Нет расходов за период</p>
            ) : (
              <div className="flex items-center gap-4">
                <svg width="130" height="130" viewBox="0 0 130 130" className="shrink-0">
                  <g transform="rotate(-90 65 65)">
                    <circle cx="65" cy="65" r="52" fill="none" stroke="var(--surface-2)" strokeWidth="16" />
                    {arcs.map((a, i) => (
                      <circle
                        key={i}
                        cx="65"
                        cy="65"
                        r="52"
                        fill="none"
                        stroke={a.color}
                        strokeWidth="16"
                        strokeDasharray={`${a.len} ${circumference - a.len}`}
                        strokeDashoffset={-a.offset}
                      />
                    ))}
                  </g>
                  <text x="65" y="60" textAnchor="middle" className="fill-muted" fontSize="9">
                    Всего
                  </text>
                  <text x="65" y="75" textAnchor="middle" className="fill-current text-main" fontSize="12" fontWeight="700">
                    {formatMoney(expenseByCategory.total, baseCurrency)}
                  </text>
                </svg>
                <div className="min-w-0 flex-1 space-y-1.5">
                  {arcs.map((a, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs">
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: a.color }} />
                      <span className="min-w-0 flex-1 truncate text-main">{a.name}</span>
                      <span className="shrink-0 text-muted">
                        {expenseByCategory.total > 0 ? `${Math.round((a.value / expenseByCategory.total) * 100)}%` : "0%"}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="mb-4 rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-3 text-sm font-semibold text-main">Динамика по месяцам</h3>
            <div className="flex h-36 items-end justify-between gap-2">
              {monthlyBars.map((b) => (
                <div key={b.key} className="flex min-w-0 flex-1 flex-col items-center gap-1">
                  <div className="flex h-28 w-full items-end justify-center gap-0.5">
                    <div
                      className="w-2.5 rounded-t bg-emerald-500"
                      style={{ height: `${Math.max(2, (b.income / maxBar) * 100)}%` }}
                      title={`Доход: ${formatMoney(b.income, baseCurrency)}`}
                    />
                    <div
                      className="w-2.5 rounded-t bg-red-400"
                      style={{ height: `${Math.max(2, (b.expense / maxBar) * 100)}%` }}
                      title={`Расход: ${formatMoney(b.expense, baseCurrency)}`}
                    />
                  </div>
                  <span className="text-[10px] text-muted">{b.label}</span>
                </div>
              ))}
            </div>
            <div className="mt-2 flex items-center justify-center gap-4 text-[11px] text-muted">
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-emerald-500" /> Доходы
              </span>
              <span className="flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm bg-red-400" /> Расходы
              </span>
            </div>
          </div>

          <div className="mb-4 rounded-xl bg-surface p-4 shadow-sm">
            <h3 className="mb-3 text-sm font-semibold text-main">Топ-5 категорий расходов</h3>
            {top5.length === 0 ? (
              <p className="py-4 text-center text-sm text-faint">Нет данных</p>
            ) : (
              <div className="space-y-2.5">
                {top5.map(([name, value], i) => {
                  const percent = expenseByCategory.total > 0 ? (value / expenseByCategory.total) * 100 : 0;
                  return (
                    <div key={name}>
                      <div className="mb-1 flex items-center justify-between text-xs">
                        <span className="text-main">
                          {i + 1}. {name}
                        </span>
                        <span className="font-semibold text-main">
                          {formatMoney(value, baseCurrency)}{" "}
                          <span className="text-muted">({percent.toFixed(0)}%)</span>
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2">
                        <div
                          className="h-full rounded-full"
                          style={{ width: `${Math.max(3, percent)}%`, background: CHART_COLORS[i % CHART_COLORS.length] }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {incomeByCategory.length > 0 && (
            <div className="mb-4 rounded-xl bg-surface p-4 shadow-sm">
              <h3 className="mb-3 text-sm font-semibold text-main">Источники дохода</h3>
              <div className="space-y-1.5">
                {incomeByCategory.slice(0, 5).map(([name, value]) => (
                  <div key={name} className="flex items-center justify-between text-sm">
                    <span className="text-main">{name}</span>
                    <span className="font-semibold text-emerald-600">{formatMoney(value, baseCurrency)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <p className="pb-2 text-center text-xs text-faint">
            Все суммы в валюте {baseCurrency}. Переводы не учитываются в доходах и расходах; их комиссии входят в расходы
            отдельной строкой «Комиссии переводов».
          </p>
        </>
      )}
    </div>
  );
}

function loadDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
