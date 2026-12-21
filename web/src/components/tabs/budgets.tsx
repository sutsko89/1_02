"use client";

/** Вкладка «Бюджеты» (реплика v1.4.0: лимиты категорий с прогрессом). */
import { ReactNode, useCallback, useEffect, useState } from "react";
import { AccountDialog, CategoryDialog } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Budget, Category, EnrichedTx } from "@/types-ui";
import { formatMoney } from "@/domain/money";
import { todayIso } from "@/domain/format";
import { deleteCategory, listAccounts, listCategories, listTransactions } from "@/db/repo";

export function BudgetsTab(): ReactNode {
  const [monthKey, setMonthKey] = useState(todayIso().slice(0, 7));
  const [categories, setCategories] = useState<Category[]>([]);
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [spending, setSpending] = useState<Map<string, { spent: number; percent: number; over: boolean }>>(new Map());
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Category | null>(null);
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);

  const load = useCallback(async () => {
    const [cats, budgetItems] = await Promise.all([listCategories({ activeOnly: false }), import("@/db/repo").then((m) => m.budgetsForMonth(monthKey))]);
    setCategories(cats);
    setBudgets(budgetItems);
    const year = Number(monthKey.slice(0, 4));
    const month = Number(monthKey.slice(5, 7));
    const from = `${monthKey}-01`;
    const to =
      month === 12
        ? `${year + 1}-01-01`
        : `${monthKey.slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
    const txs = await listTransactions({ dateFrom: from, dateTo: to });
    const spentByCategory = new Map<string, number>();
    for (const t of txs as EnrichedTx[]) {
      if (t.type !== "expense") continue;
      if (t.categoryId) spentByCategory.set(t.categoryId, (spentByCategory.get(t.categoryId) ?? 0) + t.amountMinor);
    }
    const stats = new Map<string, { spent: number; percent: number; over: boolean }>();
    for (const c of cats) {
      const limitBudget = budgetItems.find((b) => b.categoryId === c.id);
      const spent = spentByCategory.get(c.id) ?? 0;
      const limit = limitBudget?.amountMinor ?? 0;
      stats.set(c.id, {
        spent,
        percent: limit > 0 ? (spent / limit) * 100 : 0,
        over: limit > 0 && spent > limit,
      });
    }
    setSpending(stats);
  }, [monthKey]);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  const budgetOf = (categoryId: string): Budget | undefined => budgets.find((b) => b.categoryId === categoryId);

  return (
    <div className="mx-auto max-w-md px-4 py-4">
      <div className="mb-4 flex items-center gap-2">
        <label className="text-sm text-muted">Месяц:</label>
        <input
          type="month"
          value={monthKey}
          onChange={(e) => setMonthKey(e.target.value)}
          className="flex-1 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm focus:border-emerald-500 focus:outline-none"
        />
      </div>
      <div className="mb-3 grid grid-cols-3 gap-2">
        <button
          onClick={() => {
            setEditing(null);
            setDialogOpen(true);
          }}
          className="rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700"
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
        <button
          onClick={() => void (async () => {
            const accs = await listAccounts();
            if (accs.length === 0) return;
            setAccEditing(accs[0]);
            setAccOpen(true);
          })()}
          className="hidden rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
        >
          ✏️ Счёт
        </button>
      </div>
      <div className="space-y-2">
        {categories.length === 0 && <p className="py-8 text-center text-sm text-faint">Категорий нет</p>}
        {categories.map((c) => {
          const s = spending.get(c.id);
          const spent = s?.spent ?? 0;
          const percent = s?.percent ?? 0;
          const over = s?.over ?? false;
          const budget = budgetOf(c.id);
          return (
            <div key={c.id} className="rounded-xl bg-surface p-3 shadow-sm">
              <div className="mb-2 flex items-start justify-between">
                <div>
                  <p className="text-sm font-medium text-main">{c.name}</p>
                  <p className="text-xs text-muted">
                    {c.type === "income" ? "Доход" : "Расход"}
                    {!c.isArchived ? "" : " · неактивна"}
                  </p>
                </div>
                <div className="flex gap-1">
                  <button
                    onClick={() => {
                      setEditing(c);
                      setDialogOpen(true);
                    }}
                    className="p-1 text-faint active:text-main"
                  >
                    ✏️
                  </button>
                  <button
                    onClick={() =>
                      void (async () => {
                        if (
                          await confirmRequest({
                            title: `Деактивировать категорию «${c.name}»?`,
                            message: "Она исчезнет из списков, но история операций сохранится.",
                            confirmLabel: "Деактивировать",
                          })
                        ) {
                          const { saveCategory } = await import("@/db/repo");
                          await saveCategory({ id: c.id, isArchived: true });
                          await load();
                          toast("Категория деактивирована", "success");
                        }
                      })()
                    }
                    className="p-1 text-faint active:text-main"
                  >
                    ⏸
                  </button>
                  <button
                    onClick={() =>
                      void (async () => {
                        const txs = await listTransactions({});
                        const count = txs.filter((t) => t.categoryId === c.id).length;
                        if (
                          await confirmRequest({
                            title: `Удалить категорию «${c.name}»?`,
                            message: count > 0 ? `Вместе с категорией будут удалены её операции (${count}).` : "Категорию нельзя будет восстановить.",
                            danger: true,
                          })
                        ) {
                          await deleteCategory(c.id);
                          await load();
                          toast("Категория удалена", "success");
                        }
                      })()
                    }
                    className="p-1 text-faint active:text-red-500"
                  >
                    🗑
                  </button>
                </div>
              </div>
              {c.type === "expense" && budget && budget.amountMinor > 0 ? (
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="text-main">Потрачено {formatMoney(spent, budget.currency)}</span>
                    <span className={over ? "font-semibold text-red-600" : "text-muted"}>
                      из {formatMoney(budget.amountMinor, budget.currency)}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
                    <div
                      className={`h-full rounded-full ${over ? "bg-red-500" : percent > 80 ? "bg-amber-500" : "bg-emerald-500"}`}
                      style={{ width: `${Math.min(100, percent)}%` }}
                    />
                  </div>
                  <p className={`mt-1 text-xs ${over ? "font-semibold text-red-600" : "text-muted"}`}>
                    {percent.toFixed(0)}%
                    {over && " · превышен лимит"}
                  </p>
                </div>
              ) : (
                <p className="text-xs text-faint">{c.type === "expense" ? "Без лимита" : "—"}</p>
              )}
            </div>
          );
        })}
      </div>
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
