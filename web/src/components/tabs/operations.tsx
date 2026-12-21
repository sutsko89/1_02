"use client";

/** Вкладка «Операции» (реплика v1.4.0, деньги в amountMinor). */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { Select } from "@/components/ui";
import { AccountDialog, TransactionDialog } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Category, EnrichedTx, Template } from "@/types-ui";
import { buildCsv } from "@/domain/csv";
import { saveOrDownload } from "@/domain/bridge";
import { formatMoney } from "@/domain/money";
import { dayLabel, todayIso } from "@/domain/format";
import {
  balancesForAccounts,
  deleteTransaction,
  listAccounts,
  listCategories,
  listTemplates,
  listTransactions,
  saveTransaction,
} from "@/db/repo";

type Period = "day" | "week" | "month" | "all" | "custom";

const PERIOD_LABELS: Record<Period, string> = {
  day: "День",
  week: "Неделя",
  month: "Месяц",
  all: "Все",
  custom: "Свой",
};

function periodRange(period: Period, customFrom: string, customTo: string): { from: string; to: string } {
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const now = new Date();
  if (period === "day") {
    const t = iso(now);
    return { from: t, to: t };
  }
  if (period === "week") {
    const d = new Date(now);
    d.setDate(d.getDate() - 6);
    return { from: iso(d), to: iso(now) };
  }
  if (period === "month") {
    return { from: iso(new Date(now.getFullYear(), now.getMonth(), 1)), to: iso(now) };
  }
  if (period === "custom") return { from: customFrom, to: customTo };
  return { from: "", to: "" };
}

export function OperationsTab(): ReactNode {
  const [transactions, setTransactions] = useState<EnrichedTx[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [period, setPeriod] = useState<Period>("month");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [summary, setSummary] = useState({ income: 0, expense: 0, balance: 0 });
  const [txOpen, setTxOpen] = useState(false);
  const [txEditing, setTxEditing] = useState<EnrichedTx | null>(null);
  const [templateSheetOpen, setTemplateSheetOpen] = useState(false);
  const [templates, setTemplates] = useState<Array<{ id: string; categoryName: string; description: string; amountMinor: number; currency: string; accountId: string; categoryId: string | null; type: "income" | "expense" | "transfer" }>>([]);
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);
  const [baseCurrency, setBaseCurrency] = useState("RUB");

  const range = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo]);

  const load = useCallback(async () => {
    const rangeNow = periodRange(period, customFrom, customTo);
    const txs = await listTransactions({
      type: (typeFilter || undefined) as EnrichedTx["type"] | undefined,
      categoryId: categoryFilter || undefined,
      accountId: accountFilter === "all" ? undefined : accountFilter,
      dateFrom: rangeNow.from || undefined,
      dateTo: rangeNow.to || undefined,
      search: search.trim() || undefined,
    });
    setTransactions(txs);
    const [cats, accs] = await Promise.all([
      listCategories({ activeOnly: true }),
      listAccounts(),
    ]);
    setCategories(cats);
    setAccounts(accs);
    setBalances(await balancesForAccounts(accs));
    const periodTxs = await listTransactions({
      dateFrom: rangeNow.from || undefined,
      dateTo: rangeNow.to || undefined,
    });
    const income = periodTxs
      .filter((t) => t.type === "income")
      .reduce((acc, t) => acc + t.amountMinor, 0);
    const expense = periodTxs
      .filter((t) => t.type === "expense")
      .reduce((acc, t) => acc + t.amountMinor, 0);
    setSummary({ income, expense, balance: income - expense });
  }, [period, customFrom, customTo, typeFilter, categoryFilter, accountFilter, search]);

  useEffect(() => {
    load().catch((e) => toast(e instanceof Error ? e.message : "Ошибка загрузки", "error"));
  }, [load]);

  const groups = useMemo(() => {
    const byDate = new Map<string, { income: number; expense: number; items: EnrichedTx[] }>();
    for (const t of transactions) {
      const g = byDate.get(t.date) ?? { income: 0, expense: 0, items: [] };
      if (t.type === "income") g.income += t.amountMinor;
      else if (t.type === "expense") g.expense += t.amountMinor;
      g.items.push(t);
      byDate.set(t.date, g);
    }
    return Array.from(byDate.entries()).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [transactions]);

  async function exportCsv(): Promise<void> {
    const csv = buildCsv(transactions);
    const filename = `operations_${todayIso()}.csv`;
    const mode = saveOrDownload(filename, csv, "text/csv");
    if (mode === "bridge") toast("Файл сохранён в Downloads", "success");
  }

  const chipBase = "shrink-0 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition";
  const chipOff = `${chipBase} bg-surface-2 text-muted active:bg-surface-3`;
  const chipOn = `${chipBase} bg-emerald-600 text-white`;

  return (
    <div className="mx-auto max-w-md px-4 py-4">
      {/* Счета */}
      <div className="no-scrollbar mb-3 flex gap-2 overflow-x-auto pb-1">
        <button onClick={() => setAccountFilter("all")} className={accountFilter === "all" ? chipOn : chipOff}>
          Все счета
        </button>
        {accounts.map((a) => (
          <button
            key={a.id}
            onClick={() => setAccountFilter(a.id)}
            onDoubleClick={() => {
              setAccEditing(a);
              setAccOpen(true);
            }}
            className={`flex items-center gap-1.5 ${accountFilter === a.id ? chipOn : chipOff}`}
          >
            <span>{a.icon}</span>
            <span>
              {a.name} · {formatMoney(balances.get(a.id) ?? 0, a.currency)}
            </span>
          </button>
        ))}
        <button
          onClick={() => {
            setAccEditing(null);
            setAccOpen(true);
          }}
          className={`${chipOff} flex items-center gap-1`}
          title="Добавить счёт"
        >
          + Счёт
        </button>
      </div>

      {/* Сводка периода */}
      <div className="mb-4 grid grid-cols-3 gap-2 rounded-xl bg-surface p-3 shadow-sm">
        <div>
          <p className="text-xs text-muted">Доходы</p>
          <p className="text-sm font-semibold text-emerald-600">{formatMoney(summary.income, baseCurrency)}</p>
        </div>
        <div>
          <p className="text-xs text-muted">Расходы</p>
          <p className="text-sm font-semibold text-red-500">{formatMoney(summary.expense, baseCurrency)}</p>
        </div>
        <div>
          <p className="text-xs text-muted">Баланс</p>
          <p className={`text-sm font-semibold ${summary.balance >= 0 ? "text-main" : "text-red-600"}`}>
            {formatMoney(summary.balance, baseCurrency)}
          </p>
        </div>
      </div>

      {/* Периоды */}
      <div className="no-scrollbar mb-3 flex gap-2 overflow-x-auto pb-1">
        {(["day", "week", "month", "all", "custom"] as Period[]).map((p) => (
          <button
            key={p}
            onClick={() => {
              setPeriod(p);
              if (p === "custom" && !customFrom) {
                const r = periodRange("month", "", "");
                setCustomFrom(r.from);
                setCustomTo(r.to);
              }
            }}
            className={period === p ? chipOn : chipOff}
          >
            {PERIOD_LABELS[p]}
          </button>
        ))}
      </div>

      {/* Фильтры */}
      <div className="mb-3 space-y-2 rounded-xl bg-surface p-3 shadow-sm">
        <input
          type="search"
          placeholder="Поиск по описанию, категории, счёту…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main placeholder:text-faint focus:border-emerald-500 focus:outline-none"
        />
        <div className="flex gap-2">
          <Select
            value={typeFilter}
            onChange={setTypeFilter}
            className="flex-1"
            options={[
              { value: "", label: "Все типы" },
              { value: "income", label: "Доходы" },
              { value: "expense", label: "Расходы" },
            ]}
          />
          <Select
            value={categoryFilter}
            onChange={setCategoryFilter}
            className="flex-1"
            options={[
              { value: "", label: "Все категории" },
              ...categories.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
        </div>
        {period === "custom" && (
          <div className="flex gap-2">
            <input
              type="date"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              className="flex-1 rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none"
            />
            <input
              type="date"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              className="flex-1 rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none"
            />
          </div>
        )}
      </div>

      {/* Действия */}
      <div className="mb-3 grid grid-cols-3 gap-2">
        <button
          onClick={() => {
            setTxEditing(null);
            setTxOpen(true);
          }}
          className="rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700"
        >
          + Добавить
        </button>
        <button
          onClick={async () => {
            const templatesFull = await listTemplates();
            const cats = await listCategories({ activeOnly: false });
            const catName = new Map(cats.map((c) => [c.id, c.name]));
            setTemplates(
              templatesFull.map((t: Template) => ({
                id: t.id,
                categoryName: t.categoryId ? catName.get(t.categoryId) ?? "" : "",
                description: t.description,
                amountMinor: t.amountMinor,
                currency: t.currency,
                accountId: t.accountId,
                categoryId: t.categoryId,
                type: t.type,
              })),
            );
            setTemplateSheetOpen(true);
          }}
          className="rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
        >
          📋 По шаблону
        </button>
        <button
          onClick={exportCsv}
          className="rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
        >
          📤 CSV
        </button>
      </div>

      {/* Лента */}
      <div className="space-y-3">
        {groups.length === 0 && <p className="py-8 text-center text-sm text-faint">Операций не найдено</p>}
        {groups.map(([date, group]) => (
          <div key={date}>
            <div className="mb-1.5 flex items-center justify-between px-1">
              <p className="text-xs font-semibold text-muted">{dayLabel(date)}</p>
              <p className="text-xs text-faint">
                {group.income > 0 && (
                  <span className="text-emerald-600">+{formatMoney(group.income, baseCurrency)}</span>
                )}
                {group.income > 0 && group.expense > 0 && " · "}
                {group.expense > 0 && <span className="text-red-500">−{formatMoney(group.expense, baseCurrency)}</span>}
              </p>
            </div>
            <div className="space-y-2">
              {group.items.map((t) => (
                <div
                  key={t.id}
                  className="flex cursor-pointer items-center gap-3 rounded-xl bg-surface p-3 shadow-sm active:bg-surface-2"
                  onClick={() => {
                    setTxEditing(t);
                    setTxOpen(true);
                  }}
                >
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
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
                      {t.date}
                      {t.description ? ` · ${t.description}` : ""}
                    </p>
                  </div>
                  <div className="text-right">
                    <p
                      className={`text-sm font-semibold ${
                        t.type === "income" ? "text-emerald-600" : t.type === "expense" ? "text-red-500" : "text-sky-600"
                      }`}
                    >
                      {t.type === "income" ? "+" : t.type === "expense" ? "−" : ""}
                      {formatMoney(t.amountMinor, t.currency)}
                    </p>
                  </div>
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      void (async () => {
                        if (
                          await confirmRequest({
                            title: "Удалить операцию?",
                            danger: true,
                          })
                        ) {
                          await deleteTransaction(t.id);
                          await load();
                          toast("Операция удалена", "success");
                        }
                      })();
                    }}
                    className="ml-1 p-1 text-faint active:text-red-500"
                  >
                    🗑
                  </button>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Шаблоны: быстрая операция */}
      {templateSheetOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50" onClick={() => setTemplateSheetOpen(false)}>
          <div
            className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="mb-3 text-lg font-semibold text-main">Создать по шаблону</h3>
            {templates.length === 0 ? (
              <p className="py-6 text-center text-sm text-faint">Нет сохранённых шаблонов</p>
            ) : (
              <div className="space-y-2">
                {templates.map((t) => (
                  <button
                    key={t.id}
                    onClick={() =>
                      void (async () => {
                        await saveTransaction({
                          type: t.type,
                          amountMinor: t.amountMinor,
                          currency: t.currency,
                          accountId: t.accountId || (accountFilter !== "all" ? accountFilter : ""),
                          toAccountId: null,
                          categoryId: t.categoryId,
                          date: todayIso(),
                          description: t.description,
                        });
                        setTemplateSheetOpen(false);
                        await load();
                      })()
                    }
                    className="flex w-full items-center justify-between rounded-lg bg-surface-2 px-3 py-3 text-left active:bg-surface-3"
                  >
                    <div>
                      <p className="text-sm font-medium text-main">{t.categoryName || "—"}</p>
                      <p className="text-xs text-muted">{t.description || ""}</p>
                    </div>
                    <p className="text-sm font-semibold text-main">{formatMoney(t.amountMinor, t.currency)}</p>
                  </button>
                ))}
              </div>
            )}
            <button
              onClick={() => setTemplateSheetOpen(false)}
              className="mt-3 w-full rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3"
            >
              Закрыть
            </button>
          </div>
        </div>
      )}

      <TransactionDialog
        open={txOpen}
        onClose={() => setTxOpen(false)}
        transaction={
          txEditing
            ? {
                id: txEditing.id,
                type: txEditing.type,
                amountMinor: txEditing.amountMinor,
                currency: txEditing.currency,
                accountId: txEditing.accountId,
                toAccountId: txEditing.toAccountId,
                categoryId: txEditing.categoryId,
                date: txEditing.date,
                description: txEditing.description,
              }
            : null
        }
        defaultAccountId={accountFilter !== "all" ? accountFilter : null}
        onSaved={load}
      />
      <AccountDialog
        open={accOpen}
        onClose={() => setAccOpen(false)}
        account={accEditing}
        onSaved={load}
      />
    </div>
  );
}

