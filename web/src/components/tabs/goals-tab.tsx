"use client";

/**
 * Финансовые цели (копилки) (T3.4): подвкладка «Бюджеты → Цели».
 *  - CRUD целей (название, targetMinor, currency, linkedAccountId → счёт
 *    type="savings", targetDate, icon, color, isCompleted);
 *  - карточка: прогресс, текущий остаток счёта, «откладывать X/мес»
 *    (если задана дата — domain/goals.ts);
 *  - «Пополнить» открывает перевод (transfer) на linkedAccountId —
 *    не портит расходы месяца.
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { TransactionDialog, IconColorPicker } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Goal } from "@/types-ui";
import { useBackClose } from "@/domain/back-close";
import { fmtMoney, haptic } from "@/domain/preferences";
import { ACCOUNT_ICONS, localTodayIso } from "@/domain/format";
import { toMinor } from "@/domain/money";
import { goalBalanceInGoalCurrency, goalMonthlyPlan, goalPercent } from "@/domain/goals";
import { toRateLike } from "@/domain/rates";
import { accountBalance } from "@/domain/balance";
import { CATEGORY_COLORS } from "@/domain/category-visuals";
import { listAccounts, listExchangeRates, listGoals, listTransactions, saveGoal, deleteGoal } from "@/db/repo";
import { useTabDataReload } from "./use-tab-reload";
import { loadFamilySettings } from "@/db/db";

export function GoalsSection({ active = true }: { active?: boolean }): ReactNode {
  const [loading, setLoading] = useState(true);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [rates, setRates] = useState<Awaited<ReturnType<typeof listExchangeRates>>>([]);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Goal | null>(null);
  const [topUpGoal, setTopUpGoal] = useState<Goal | null>(null);

  const load = useCallback(async () => {
    const db = getDb();
    const [fs, goalList, accs, txList, rateList] = await Promise.all([
      loadFamilySettings(db),
      listGoals(),
      listAccounts(),
      listTransactions({}),
      listExchangeRates(),
    ]);
    setGoals(goalList);
    setAccounts(accs);
    setRates(rateList);
    setBaseCurrency(fs.baseCurrency || "RUB");
    const map = new Map<string, number>();
    for (const a of accs) map.set(a.id, accountBalance(a, txList));
    setBalances(map);
    setLoading(false);
  }, []);

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  // v2.0.0 (B0.2): скрытая вкладка не перезагружается — dirtyRef до показа.
  useTabDataReload(active, load);

  const savingsAccounts = useMemo(() => accounts.filter((a) => a.type === "savings"), [accounts]);

  async function remove(goal: Goal): Promise<void> {
    if (
      await confirmRequest({
        title: `Удалить цель «${goal.name}»?`,
        message: "Счёт-копилка и операции сохранятся — удаляется только цель.",
        danger: true,
        confirmLabel: "Удалить",
      })
    ) {
      // v2.1.2 (P2): async-мутации БД в try/catch — сбой показывает toast,
      // а не молча прерывает обработчик.
      try {
        await deleteGoal(goal.id);
        haptic();
        await load();
        toast("Цель удалена", "success");
      } catch (e) {
        toast(e instanceof Error ? e.message : "Не удалось удалить цель", "error");
      }
    }
  }

  if (loading) {
    return <p className="py-10 text-center text-sm text-faint">Загрузка…</p>;
  }

  return (
    <div className="space-y-3">
      <button
        onClick={() => {
          setEditing(null);
          setDialogOpen(true);
        }}
        disabled={savingsAccounts.length === 0}
        className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-50"
      >
        + Новая цель
      </button>
      {savingsAccounts.length === 0 && (
        <p className="rounded-xl bg-surface p-3 text-xs text-muted shadow-sm">
          Для цели нужен счёт-копилка (тип «Накопления»). Создайте его в разделе «Операции» → «+ Счёт».
        </p>
      )}

      {goals.length === 0 ? (
        <p className="rounded-xl bg-surface py-10 text-center text-sm text-faint shadow-sm">
          Целей ещё нет. Создайте копилку — например, «Отпуск» или «Новый телефон».
        </p>
      ) : (
        goals.map((g) => {
          const acc = accounts.find((a) => a.id === g.linkedAccountId);
          const balanceInGoal = acc ? goalBalanceInGoalCurrency(balances.get(acc.id) ?? 0, acc.currency, g, rates.map(toRateLike)) : null;
          // v2.1.2 (P2): нет курса счёт → цель — явное предупреждение вместо
          // молчаливых 0% (баланс в валюте цели не считается).
          const rateMissing = acc !== undefined && acc.currency !== g.currency && balanceInGoal === null;
          const current = balanceInGoal ?? 0;
          const percent = goalPercent(current, g);
          const plan = goalMonthlyPlan(g, current, localTodayIso());
          return (
            <div key={g.id} className="rounded-xl bg-surface p-4 shadow-sm">
              <div className="mb-2 flex items-start justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-lg" style={{ backgroundColor: `${g.color}22` }}>
                    {g.icon}
                  </span>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-main">{g.name}</p>
                    <p className="truncate text-xs text-muted">
                      {acc ? `${acc.icon} ${acc.name}` : "счёт не найден"}
                      {g.targetDate ? ` · до ${g.targetDate.slice(8, 10)}.${g.targetDate.slice(5, 7)}.${g.targetDate.slice(0, 4)}` : ""}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 gap-1">
                  <button onClick={() => { setEditing(g); setDialogOpen(true); }} className="p-1 text-faint active:text-main" title="Редактировать">✏️</button>
                  <button onClick={() => void remove(g)} className="p-1 text-faint active:text-red-500" title="Удалить">🗑</button>
                </div>
              </div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="tabular-nums text-main">{fmtMoney(current, g.currency)} из {fmtMoney(g.targetMinor, g.currency)}</span>
                <span className={g.isCompleted ? "font-semibold text-emerald-600" : "text-muted"}>{percent.toFixed(0)}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-surface-2">
                <div
                  className={`h-full rounded-full ${percent >= 100 ? "bg-emerald-600" : "bg-emerald-500"}`}
                  style={{ width: `${Math.min(100, Math.max(3, percent))}%` }}
                />
              </div>
              {rateMissing && (
                <p className="mt-1.5 text-xs font-medium text-amber-600">
                  Нет курса {acc?.currency} → {g.currency} — задайте его в Настройках → Валюты
                </p>
              )}
              {plan && percent < 100 && !rateMissing && (
                <p className="mt-1.5 text-xs text-muted">
                  Откладывать ≈ <span className="font-semibold tabular-nums text-main">{fmtMoney(plan.perMonth, g.currency)}</span> в месяц ({plan.monthsLeft} мес.)
                </p>
              )}
              {percent >= 100 && !g.isCompleted && !rateMissing && (
                <div className="mt-1.5 flex items-center justify-between">
                  <p className="text-xs font-medium text-emerald-600">🎉 Цель достигнута!</p>
                  <button
                    onClick={() => void (async () => {
                      // v2.1.2 (P2): async-мутация в try/catch с toast-ошибкой.
                      try {
                        await saveGoal({ id: g.id, isCompleted: true });
                        haptic();
                        await load();
                        toast("Цель закрыта", "success");
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось закрыть цель", "error");
                      }
                    })()}
                    className="rounded-lg bg-emerald-600 px-2.5 py-1 text-xs font-semibold text-white active:bg-emerald-700"
                  >
                    Закрыть цель
                  </button>
                </div>
              )}
              <button
                onClick={() => setTopUpGoal(g)}
                className="mt-3 w-full rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
              >
                Пополнить (перевод на копилку)
              </button>
            </div>
          );
        })
      )}

      <GoalDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        goal={editing}
        savingsAccounts={savingsAccounts}
        defaultCurrency={baseCurrency}
        onSaved={() => {
          setDialogOpen(false);
          void load();
        }}
      />

      {topUpGoal && (
        <TransactionDialog
          open={topUpGoal !== null}
          onClose={() => setTopUpGoal(null)}
          transaction={{
            type: "transfer",
            amountMinor: 0,
            currency: accounts.find((a) => a.id === topUpGoal.linkedAccountId)?.currency ?? baseCurrency,
            accountId: accounts.find((a) => a.type !== "savings" && !a.isArchived)?.id ?? accounts[0]?.id ?? "",
            toAccountId: topUpGoal.linkedAccountId,
            date: localTodayIso(),
            description: `Пополнение цели: ${topUpGoal.name}`,
          }}
          onSaved={() => {
            setTopUpGoal(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function GoalDialog({
  open,
  onClose,
  goal,
  savingsAccounts,
  defaultCurrency,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  goal: Goal | null;
  savingsAccounts: Account[];
  defaultCurrency: string;
  onSaved: () => void;
}): ReactNode {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency);
  const [linkedAccountId, setLinkedAccountId] = useState("");
  const [targetDate, setTargetDate] = useState("");
  const [icon, setIcon] = useState("🎯");
  const [color, setColor] = useState("#2E7D32");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // v1.8.1 (P1.6): системный «Назад» закрывает диалог до выхода из приложения.
  useBackClose(open, onClose);

  useEffect(() => {
    if (!open) return;
    setError("");
    setName(goal?.name ?? "");
    setTarget(goal ? String(goal.targetMinor / 100) : "");
    setCurrency(goal?.currency ?? defaultCurrency);
    setLinkedAccountId(goal?.linkedAccountId ?? savingsAccounts[0]?.id ?? "");
    setTargetDate(goal?.targetDate ?? "");
    setIcon(goal?.icon ?? "🎯");
    setColor(goal?.color ?? "#2E7D32");
  }, [open, goal, defaultCurrency, savingsAccounts]);

  async function save(): Promise<void> {
    if (!name.trim()) {
      setError("Введите название цели");
      return;
    }
    let targetMinor = 0;
    try {
      targetMinor = toMinor(target);
    } catch {
      setError("Некорректная сумма");
      return;
    }
    if (targetMinor <= 0) {
      setError("Сумма цели должна быть положительной");
      return;
    }
    if (!linkedAccountId) {
      setError("Выберите счёт-копилку");
      return;
    }
    setSaving(true);
    try {
      await saveGoal({
        id: goal?.id,
        name: name.trim(),
        targetMinor,
        currency,
        linkedAccountId,
        targetDate: targetDate || null,
        icon,
        color,
        isCompleted: goal?.isCompleted ?? false,
      });
      haptic();
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;
  return (
    <div className="anim-fade fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div className="safe-bottom max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-5 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-3 text-lg font-semibold text-main">{goal ? "Редактировать цель" : "Новая цель"}</h2>
        <label className="mb-1 block text-xs font-medium text-muted">Название</label>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Отпуск" className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Сумма цели ({currency})</label>
        <input value={target} onChange={(e) => setTarget(e.target.value)} inputMode="decimal" placeholder="100000" className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm tabular-nums text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Счёт-копилка (накопления)</label>
        <select value={linkedAccountId} onChange={(e) => setLinkedAccountId(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none">
          {savingsAccounts.map((a) => (
            <option key={a.id} value={a.id}>{a.icon} {a.name}</option>
          ))}
        </select>
        <label className="mb-1 block text-xs font-medium text-muted">Дата достижения (необязательно)</label>
        <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        <IconColorPicker
          icon={icon}
          color={color}
          onChange={(i, c) => {
            setIcon(i);
            setColor(c);
          }}
        />
        {error && <p className="mb-2 text-xs font-medium text-red-600">{error}</p>}
        <div className="mt-3 flex gap-2">
          <button onClick={onClose} className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3">Отмена</button>
          <button onClick={() => void save()} disabled={saving} className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-60">Сохранить</button>
        </div>
      </div>
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
