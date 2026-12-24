"use client";

/**
 * Вкладка «Бюджеты» (v1.5, T1.5 + v1.8.0 T3.4/T3.5): подвкладки «Лимиты» /
 * «Цели» / «Долги». Лимиты: расчётный месяц от дня зарплаты
 * (FamilySettings.budgetPeriodStartDay), общий бюджет __total__ (с комиссиями
 * переводов), лимиты категорий с прогрессом 80/100% и перерасходом, rollover,
 * закрытые прошлые периоды (isLocked — read-only). Цели — GoalsSection (T3.4),
 * долги — DebtsSection (T3.5).
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { AccountDialog, CategoryDialog } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Budget, Category, EnrichedTx } from "@/types-ui";
import { fmtMoney } from "@/domain/preferences";
import { todayIso } from "@/domain/format";
import { TOTAL_BUDGET_CATEGORY_ID, budgetTier, effectiveLimit, getBudgetPeriod, isPeriodLocked, periodFromMonthKey, spentForBudget } from "@/domain/budgets";
import { TRANSFER_FEE_CATEGORY_ID } from "@/domain/balance";
import { categoryIcon } from "@/domain/category-visuals";
import { useBackClose } from "@/domain/back-close";
import { filterTxByScope } from "@/domain/sync/scope";
import { ScopeFilter } from "@/db/schema";
import { deleteCategory, listAccounts, listCategories, listExchangeRates, listTransactions, upsertBudget } from "@/db/repo";
import { GoalsSection } from "./goals-tab";
import { DebtsSection } from "./debts-tab";
import { useTabDataReload } from "./use-tab-reload";
import { loadFamilySettings, loadLocalSettings } from "@/db/db";

const MONTH_KEYS_BACK = 12;

function monthKeyShift(monthKey: string, delta: number): string {
  const y = Number(monthKey.slice(0, 4));
  const m = Number(monthKey.slice(5, 7)) - 1 + delta;
  const ny = y + Math.floor(m / 12);
  const nm = ((m % 12) + 12) % 12;
  return `${ny}-${String(nm + 1).padStart(2, "0")}`;
}

type BudgetsSubTab = "limits" | "goals" | "debts";

export function BudgetsTab({ active = true }: { active?: boolean }): ReactNode {
  const [subTab, setSubTab] = useState<BudgetsSubTab>("limits");
  return (
    <div className="mx-auto max-w-md px-4 py-4 lg:max-w-5xl">
      <div className="mb-3 grid grid-cols-3 gap-2 rounded-xl bg-surface p-1 shadow-sm">
        {(
          [
            { key: "limits", label: "Лимиты" },
            { key: "goals", label: "Цели" },
            { key: "debts", label: "Долги" },
          ] as Array<{ key: BudgetsSubTab; label: string }>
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
      {subTab === "limits" && <LimitsSection active={active && subTab === "limits"} />}
      {subTab === "goals" && <GoalsSection active={active && subTab === "goals"} />}
      {subTab === "debts" && <DebtsSection active={active && subTab === "debts"} />}
    </div>
  );
}

function LimitsSection({ active = true }: { active?: boolean }): ReactNode {
  const [monthKey, setMonthKey] = useState(todayIso().slice(0, 7));
  const [startDay, setStartDay] = useState(1);
  const [categories, setCategories] = useState<Category[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [totalBudget, setTotalBudget] = useState<Budget | null>(null);
  const [totalSpent, setTotalSpent] = useState(0);
  const [totalSkipped, setTotalSkipped] = useState(0);
  const [feesSpent, setFeesSpent] = useState(0);
  const [spending, setSpending] = useState<Map<string, { spent: number; percent: number; over: boolean; limit: number; skipped: number }>>(new Map());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Category | null>(null);
  const [totalEditOpen, setTotalEditOpen] = useState(false);
  // v2.1.0 (C21): системный «Назад» закрывает диалог общего бюджета (как
  // шторки быстрого ввода) — раньше диалог нельзя было закрыть «Назад».
  useBackClose(totalEditOpen, () => setTotalEditOpen(false));
  const [totalInput, setTotalInput] = useState("");
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);

  const period = useMemo(() => periodFromMonthKey(monthKey, startDay), [monthKey, startDay]);
  const currentPeriodMonthKey = useMemo(() => getBudgetPeriod(todayIso(), startDay).monthKey, [startDay]);
  const locked = isPeriodLocked(monthKey, currentPeriodMonthKey);

  const load = useCallback(async () => {
    const fs = await loadFamilySettings(getDb());
    const day = Math.min(Math.max(fs.budgetPeriodStartDay, 1), 28);
    setStartDay(day);
    const [cats, budgetItems] = await Promise.all([
      listCategories({ activeOnly: false }),
      import("@/db/repo").then((m) => m.budgetsForMonth(monthKey)),
    ]);
    setCategories(cats);
    setBudgets(budgetItems.filter((b) => b.categoryId !== TOTAL_BUDGET_CATEGORY_ID));
    setTotalBudget(budgetItems.find((b) => b.categoryId === TOTAL_BUDGET_CATEGORY_ID) ?? null);
    const range = periodFromMonthKey(monthKey, day);
    const rawTxs = await listTransactions({ dateFrom: range.from, dateTo: range.to });
    // Этап 2 (T2.4): единый ScopeFilter в бюджетах (дефолт из FamilySettings).
    const [accs, local] = await Promise.all([listAccounts(), loadLocalSettings(getDb())]);
    const budgetScope = (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine";
    const txs =
      budgetScope !== "all_family"
        ? filterTxByScope(rawTxs as EnrichedTx[], accs, local.currentMemberId, budgetScope)
        : (rawTxs as EnrichedTx[]);
    // v2.1.2 (P1 ревью v2.1.1): listExchangeRates() отбрасывает tombstones —
    // удалённый ручной курс больше не участвует в расчёте бюджетов (раньше
    // прямой getAll читал и удалённые курсы).
    const rates = await listExchangeRates();
    // Общий бюджет: расходы + комиссии переводов.
    const total = spentForBudget(txs as EnrichedTx[], { categoryId: TOTAL_BUDGET_CATEGORY_ID, currency: budgetItems.find((b) => b.categoryId === TOTAL_BUDGET_CATEGORY_ID)?.currency ?? fs.baseCurrency }, rates);
    setTotalSpent(total.spent);
    setTotalSkipped(total.skipped);
    // v2.1.2 (P2): комиссии — только обычных переводов (debtId == null, как в
    // budgets.ts spentForBudget: долговые переводы не входят). feeMinor хранится
    // в валюте счёта-источника: при t.currency === totalCurrency берём как есть
    // (унисон с фиксом PR 1 в budgets.ts), иначе — снимок курса операции
    // (baseCurrencyCode === totalCurrency).
    const totalCurrency = budgetItems.find((b) => b.categoryId === TOTAL_BUDGET_CATEGORY_ID)?.currency ?? fs.baseCurrency;
    setFeesSpent(
      (txs as EnrichedTx[])
        .filter((t) => t.type === "transfer" && !t.deletedAt && t.debtId == null)
        .reduce((acc, t) => {
          if (t.currency === totalCurrency) return acc + (t.feeMinor || 0);
          if (t.baseCurrencyCode === totalCurrency) return acc + Math.round((t.feeMinor || 0) * (t.exchangeRateToBase || 1));
          return acc;
        }, 0),
    );
    // Лимиты категорий: rollover подтягивает остаток прошлого периода.
    const prevStats = new Map<string, { limit: number; spent: number }>();
    const prevKey = monthKeyShift(monthKey, -1);
    // v1.5.1 (P0): читаем ПРЕДЫДУЩИЙ ЗАКРЫТЫЙ период (rollover всегда
    // работает от закрытого prevKey). Раньше условие было инвертировано
    // (!isPeriodLocked): для текущего месяца prevKey < current всегда даёт
    // isPeriodLocked = true, «!» делало false — prevStats оставалась пустой
    // и перенос остатка/перерасхода не работал ровно там, где он нужен.
    if (isPeriodLocked(prevKey, currentPeriodMonthKey)) {
      const prevBudgets = (await import("@/db/repo")).budgetsForMonth(prevKey);
      const prevRange = periodFromMonthKey(prevKey, day);
      const prevRawTxs = await listTransactions({ dateFrom: prevRange.from, dateTo: prevRange.to });
      // v1.6.1 (баг v1.6.0): rollover считал остаток прошлого периода по ВСЕМ
      // операциям — при ScopeFilter «только мои» в перенос попадали чужие траты.
      const prevTxs =
        budgetScope !== "all_family"
          ? filterTxByScope(prevRawTxs as EnrichedTx[], accs, local.currentMemberId, budgetScope)
          : (prevRawTxs as EnrichedTx[]);
      // v2.1.2 (P2): перенос — только при совпадении валют прошлого и текущего
      // лимитов: суммы разных валют не складываются в effectiveLimit (конвертация
      // прошлого лимита не делаем намеренно — нет курса, значит нет и переноса).
      const currentByCategory = new Map(
        budgetItems.filter((b) => b.categoryId !== TOTAL_BUDGET_CATEGORY_ID).map((b) => [b.categoryId, b]),
      );
      for (const b of await prevBudgets) {
        if (b.categoryId === TOTAL_BUDGET_CATEGORY_ID) continue;
        const curBudget = currentByCategory.get(b.categoryId);
        if (!curBudget || curBudget.currency !== b.currency) continue;
        const spent = spentForBudget(prevTxs as EnrichedTx[], b, rates).spent;
        prevStats.set(b.categoryId, { limit: b.amountMinor, spent });
      }
    }
    const stats = new Map<string, { spent: number; percent: number; over: boolean; limit: number; skipped: number }>();
    for (const c of cats) {
      const b = budgetItems.find((x) => x.categoryId === c.id);
      if (!b) continue;
      const res = spentForBudget(txs as EnrichedTx[], b, rates);
      const limit = effectiveLimit(b, prevStats.get(c.id));
      const tier = budgetTier(res.spent, limit);
      stats.set(c.id, {
        spent: res.spent,
        percent: tier.percent,
        over: tier.tier === "over",
        limit,
        skipped: res.skipped,
      });
    }
    setSpending(stats);
  }, [monthKey, currentPeriodMonthKey]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // v1.5.1: быстрый ввод «+» с любой вкладки; v2.0.0 (B0.2): скрытая вкладка
  // не перезагружается — dirtyRef до показа (useTabDataReload).
  useTabDataReload(active, load);

  async function saveTotalBudget(): Promise<void> {
    let amountMinor: number | null = null;
    if (totalInput.trim()) {
      const { toMinor } = await import("@/domain/money");
      try {
        amountMinor = toMinor(totalInput);
      } catch {
        toast("Лимит должен быть числом", "error");
        return;
      }
    }
    try {
      await upsertBudget(TOTAL_BUDGET_CATEGORY_ID, monthKey, amountMinor, {
        currency: totalBudget?.currency,
        rolloverEnabled: totalBudget?.rolloverEnabled ?? false,
      });
      setTotalEditOpen(false);
      await load();
      toast(amountMinor ? "Общий бюджет сохранён" : "Общий бюджет удалён", "success");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось сохранить", "error");
    }
  }

  return (
    <div>
      {/* Выбор расчётного периода (месяц-НАЧАЛО периода) */}
      <div className="mb-3 flex items-center gap-2">
        <button
          onClick={() => setMonthKey(monthKeyShift(monthKey, -1))}
          className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-main active:bg-surface-3"
          aria-label="Предыдущий период"
        >
          ←
        </button>
        <div className="flex-1 text-center">
          <input
            type="month"
            value={monthKey}
            onChange={(e) => e.target.value && setMonthKey(e.target.value)}
            className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-center focus:border-emerald-500 focus:outline-none"
          />
          <p className="mt-1 text-xs text-muted">
            период {period.from.slice(8, 10)}.{period.from.slice(5, 7)} – {period.to.slice(8, 10)}.{period.to.slice(5, 7)} (зарплата {startDay}-го)
          </p>
        </div>
        <button
          onClick={() => setMonthKey(monthKeyShift(monthKey, 1))}
          className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-main active:bg-surface-3"
          aria-label="Следующий период"
        >
          →
        </button>
      </div>

      {locked && (
        <div className="mb-3 rounded-xl border border-slate-300 bg-surface-2 px-3 py-2 text-xs text-muted">
          🔒 Период закрыт (прошлый). Лимиты не редактируются — смена дня зарплаты не перекраивает историю (T1.5.2).
        </div>
      )}

      {/* Общий бюджет __total__ (расходы + комиссии переводов) */}
      <div className="mb-3 rounded-xl bg-surface p-3 shadow-sm">
        <div className="mb-2 flex items-start justify-between">
          <div>
            <p className="text-sm font-medium text-main">Общий бюджет периода</p>
            <p className="text-xs text-muted">включает «Комиссии переводов»{totalSkipped > 0 ? ` · ${totalSkipped} без курса` : ""}</p>
          </div>
          <button
            onClick={() => {
              setTotalInput(totalBudget ? String(totalBudget.amountMinor / 100) : "");
              setTotalEditOpen(true);
            }}
            disabled={locked}
            className="rounded-lg bg-surface-2 px-3 py-1.5 text-xs font-medium text-main active:bg-surface-3 disabled:opacity-50"
          >
            {totalBudget ? "Изменить" : "+ Лимит"}
          </button>
        </div>
        {totalBudget && totalBudget.amountMinor > 0 ? (
          (() => {
            const tier = budgetTier(totalSpent, totalBudget.amountMinor);
            return (
              <div>
                <div className="mb-1 flex justify-between text-xs">
                  <span className="text-main">
                    Потрачено {fmtMoney(totalSpent, totalBudget.currency)}
                    {feesSpent > 0 && ` (из них комиссии ${fmtMoney(feesSpent, totalBudget.currency)})`}
                  </span>
                  <span className={tier.tier === "over" ? "font-semibold text-red-600" : "text-muted"}>
                    из {fmtMoney(totalBudget.amountMinor, totalBudget.currency)}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
                  <div
                    className={`h-full rounded-full ${tier.tier === "over" ? "bg-red-500" : tier.tier === "warn" ? "bg-amber-500" : "bg-emerald-500"}`}
                    style={{ width: `${Math.min(100, tier.percent)}%` }}
                  />
                </div>
                <p className={`mt-1 text-xs ${tier.tier === "over" ? "font-semibold text-red-600" : "text-muted"}`}>
                  {tier.percent.toFixed(0)}%
                  {tier.tier === "over" && ` · перерасход ${fmtMoney(tier.overspend, totalBudget.currency)}`}
                </p>
              </div>
            );
          })()
        ) : (
          <p className="text-xs text-faint">Лимит не задан. Общий бюджет показывает: расходы + комиссии переводов.</p>
        )}
      </div>

      {/* Категории */}
      <div className="mb-3 grid grid-cols-2 gap-2">
        <button
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
          disabled={locked}
          className="rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-50"
        >
          + Категория
        </button>
        <button
          onClick={() => {
            setAccEditing(null);
            setAccOpen(true);
          }}
          className="rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
        >
          + Счёт
        </button>
      </div>
      <div className="space-y-2">
        {categories.length === 0 && <p className="py-8 text-center text-sm text-faint">Категорий нет</p>}
        {categories.map((c) => {
          const s = spending.get(c.id);
          const budget = budgets.find((b) => b.categoryId === c.id);
          const Icon = categoryIcon(c.icon);
          const spent = s?.spent ?? 0;
          const limit = s?.limit ?? budget?.amountMinor ?? 0;
          const tier = budgetTier(spent, limit);
          const hasBudget = budget && budget.amountMinor > 0 && c.type === "expense";
          return (
            <div key={c.id} className="rounded-xl bg-surface p-3 shadow-sm">
              <div className="mb-2 flex items-start justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
                    style={{ backgroundColor: `${c.color}22`, color: c.color }}
                  >
                    {Icon ? <Icon size={15} /> : <span className="text-xs font-bold">{c.name.slice(0, 1)}</span>}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-main">{c.name}</p>
                    <p className="text-xs text-muted">
                      {c.type === "income" ? "Доход" : "Расход"}
                      {budget?.rolloverEnabled ? " · rollover" : ""}
                      {!c.isArchived ? "" : " · в архиве"}
                    </p>
                  </div>
                </div>
                <div className="flex gap-1">
                  <button
                    onClick={() => {
                      setEditing(c);
                      setDialogOpen(true);
                    }}
                    disabled={locked}
                    className="p-1 text-faint active:text-main disabled:opacity-40"
                    title="Редактировать"
                  >
                    ✏️
                  </button>
                  <button
                    onClick={() =>
                      void (async () => {
                        if (
                          await confirmRequest({
                            title: `Архивировать категорию «${c.name}»?`,
                            message: "Она исчезнет из формы нового ввода, но история и отчёты сохранятся.",
                            confirmLabel: "Архивировать",
                          })
                        ) {
                          const { archiveCategory } = await import("@/db/repo");
                          await archiveCategory(c.id);
                          await load();
                          toast("Категория в архиве", "success");
                        }
                      })()
                    }
                    disabled={locked}
                    className="p-1 text-faint active:text-main disabled:opacity-40"
                    title="Архивировать"
                  >
                    📦
                  </button>
                  <button
                    onClick={() =>
                      void (async () => {
                        const txs = await listTransactions({});
                        const count = txs.filter((t) => t.categoryId === c.id).length;
                        if (
                          await confirmRequest({
                            title: `Удалить категорию «${c.name}»?`,
                            message:
                              count > 0
                                ? `У категории есть операции (${count}) — удаление недоступно. Используйте архивацию.`
                                : "Категорию нельзя будет восстановить.",
                            danger: true,
                            confirmLabel: count > 0 ? "Архивировать" : "Удалить",
                          })
                        ) {
                          try {
                            if (count > 0) {
                              const { archiveCategory } = await import("@/db/repo");
                              await archiveCategory(c.id);
                              toast("Категория в архиве", "success");
                            } else {
                              await deleteCategory(c.id);
                              toast("Категория удалена", "success");
                            }
                            await load();
                          } catch (e) {
                            toast(e instanceof Error ? e.message : "Ошибка", "error");
                          }
                        }
                      })()
                    }
                    className="p-1 text-faint active:text-red-500"
                    title="Удалить (только без операций)"
                  >
                    🗑
                  </button>
                </div>
              </div>
              {hasBudget && limit > 0 ? (
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="text-main">
                      Потрачено {fmtMoney(spent, budget!.currency)}
                      {s && s.skipped > 0 ? ` (${s.skipped} без курса)` : ""}
                    </span>
                    <span className={tier.tier === "over" ? "font-semibold text-red-600" : "text-muted"}>
                      из {fmtMoney(limit, budget!.currency)}
                      {budget!.rolloverEnabled ? " (с переносом)" : ""}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
                    <div
                      className={`h-full rounded-full ${tier.tier === "over" ? "bg-red-500" : tier.tier === "warn" ? "bg-amber-500" : "bg-emerald-500"}`}
                      style={{ width: `${Math.min(100, tier.percent)}%` }}
                    />
                  </div>
                  <p className={`mt-1 text-xs ${tier.tier === "over" ? "font-semibold text-red-600" : "text-muted"}`}>
                    {tier.percent.toFixed(0)}%
                    {tier.tier === "over" && ` · перерасход ${fmtMoney(tier.overspend, budget!.currency)}`}
                    {tier.tier === "warn" && " · 80% лимита"}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-faint">{c.type === "expense" ? "Без лимита" : "—"}</p>
              )}
            </div>
          );
        })}
      </div>

      {/* Диалог общего бюджета */}
      {totalEditOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={() => setTotalEditOpen(false)}>
          <div className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-5 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="mb-3 text-lg font-semibold text-main">Общий бюджет периода</h2>
            <label className="mb-1 block text-xs font-medium text-muted">Лимит на весь период (0/пусто = удалить)</label>
            <input
              type="text"
              inputMode="decimal"
              value={totalInput}
              onChange={(e) => setTotalInput(e.target.value)}
              placeholder="0"
              className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
            />
            <p className="mt-2 text-xs text-faint">
              Учитывает все расходы периода плюс «Комиссии переводов» ({TRANSFER_FEE_CATEGORY_ID === "__system_transfer_fee__" ? "системная строка" : ""}).
            </p>
            <div className="mt-4 flex gap-2">
              <button onClick={() => setTotalEditOpen(false)} className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3">
                Отмена
              </button>
              <button onClick={() => void saveTotalBudget()} className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700">
                Сохранить
              </button>
            </div>
          </div>
        </div>
      )}

      <CategoryDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        category={editing}
        monthKey={monthKey}
        onSaved={load}
      />
      <AccountDialog open={accOpen} onClose={() => setAccOpen(false)} account={accEditing} onSaved={load} />
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
