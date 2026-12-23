"use client";

/**
 * Долги и займы (T3.5): подвкладка «Бюджеты → Долги».
 *  - разделы «Мне должны» (owed_to_me) / «Я должен» (i_owe);
 *  - остаток по единой формуле domain/debts.ts (principal + increase −
 *    repayment по !deletedAt), isClosed ставится автоматически;
 *  - долг со счётом: опциональная стартовая Transaction (debtAction="open"),
 *    движения DebtPayment + связанная Transaction — атомарно в outbox;
 *  - устный долг (без счёта): Transaction НЕ создаётся, движения только как
 *    DebtPayment с linkedTxId = null;
 *  - в аналитике долговые операции исключены из обычных доходов/расходов
 *    (debtId/debtAction, см. domain/analytics.ts).
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Debt, DebtPayment } from "@/types-ui";
import { useBackClose } from "@/domain/back-close";
import { fmtMoney, haptic } from "@/domain/preferences";
import { CURRENCIES, toMinor } from "@/domain/money";
import { localTodayIso } from "@/domain/format";
import { debtPrincipalTotal, debtRemaining, debtRepaidTotal } from "@/domain/debts";
import { deleteDebt, listDebtPayments, listDebts, saveDebt, saveDebtPayment } from "@/db/repo";
import { loadFamilySettings } from "@/db/db";

const DIRECTION_LABELS: Record<Debt["direction"], string> = {
  owed_to_me: "Мне должны",
  i_owe: "Я должен",
};

export function DebtsSection(): ReactNode {
  const [loading, setLoading] = useState(true);
  const [debts, setDebts] = useState<Debt[]>([]);
  const [payments, setPayments] = useState<DebtPayment[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<Debt | null>(null);
  const [paymentFor, setPaymentFor] = useState<{ debt: Debt; kind: DebtPayment["kind"] } | null>(null);

  const load = useCallback(async () => {
    const db = getDb();
    const [debtList, paymentList, accList, fs] = await Promise.all([
      listDebts(),
      listDebtPayments(),
      import("@/db/repo").then((m) => m.listAccounts()),
      loadFamilySettings(db),
    ]);
    setDebts(debtList);
    setPayments(paymentList);
    setAccounts(accList);
    setBaseCurrency(fs.baseCurrency || "RUB"); // v1.8.1: дефолт валюты нового долга
    setLoading(false);
  }, []);

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  useEffect(() => {
    const onDataChanged = () => void load().catch(() => undefined);
    window.addEventListener("kaznachei-data-changed", onDataChanged);
    return () => window.removeEventListener("kaznachei-data-changed", onDataChanged);
  }, [load]);

  const byDebt = useMemo(() => {
    const map = new Map<string, DebtPayment[]>();
    for (const p of payments) {
      const list = map.get(p.debtId) ?? [];
      list.push(p);
      map.set(p.debtId, list);
    }
    return map;
  }, [payments]);

  function split(dir: Debt["direction"]): Array<{ debt: Debt; remaining: number; principal: number; repaid: number }> {
    return debts
      .filter((d) => d.direction === dir)
      .map((d) => {
        const list = byDebt.get(d.id) ?? [];
        return { debt: d, remaining: debtRemaining(d, list), principal: debtPrincipalTotal(d, list), repaid: debtRepaidTotal(list) };
      })
      .sort((a, b) => Number(a.debt.isClosed) - Number(b.debt.isClosed) || b.principal - a.principal);
  }

  async function remove(debt: Debt): Promise<void> {
    if (
      await confirmRequest({
        title: `Удалить долг «${debt.counterparty}»?`,
        message: "Связанные операции и платежи сохранятся в истории — удаляется только запись долга.",
        danger: true,
        confirmLabel: "Удалить",
      })
    ) {
      await deleteDebt(debt.id);
      haptic();
      await load();
      toast("Долг удалён", "success");
    }
  }

  if (loading) {
    return <p className="py-10 text-center text-sm text-faint">Загрузка…</p>;
  }

  const owedToMe = split("owed_to_me");
  const iOwe = split("i_owe");

  return (
    <div className="space-y-3">
      <button
        onClick={() => {
          setEditing(null);
          setDialogOpen(true);
        }}
        className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700"
      >
        + Новый долг
      </button>

      {debts.length === 0 ? (
        <p className="rounded-xl bg-surface py-10 text-center text-sm text-faint shadow-sm">
          Долгов нет. Записывайте займы друзьям и кредиты — движения по счёту и устные долги считаются отдельно.
        </p>
      ) : (
        <>
          <DebtGroup title="Мне должны" subtitle="деньги, которые вернут вам" rows={owedToMe} accounts={accounts} paymentsByDebt={byDebt} onPay={(debt, kind) => setPaymentFor({ debt, kind })} onEdit={(d) => { setEditing(d); setDialogOpen(true); }} onRemove={(d) => void remove(d)} />
          <DebtGroup title="Я должен" subtitle="ваши долги и кредиты" rows={iOwe} accounts={accounts} paymentsByDebt={byDebt} onPay={(debt, kind) => setPaymentFor({ debt, kind })} onEdit={(d) => { setEditing(d); setDialogOpen(true); }} onRemove={(d) => void remove(d)} />
        </>
      )}

      <DebtDialog
        open={dialogOpen}
        onClose={() => setDialogOpen(false)}
        debt={editing}
        accounts={accounts}
        defaultCurrency={baseCurrency}
        onSaved={() => {
          setDialogOpen(false);
          void load();
        }}
      />

      {paymentFor && (
        <PaymentDialog
          open
          debt={paymentFor.debt}
          kind={paymentFor.kind}
          onClose={() => setPaymentFor(null)}
          onSaved={() => {
            setPaymentFor(null);
            void load();
          }}
        />
      )}
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}

function DebtGroup({
  title,
  subtitle,
  rows,
  accounts,
  paymentsByDebt,
  onPay,
  onEdit,
  onRemove,
}: {
  title: string;
  subtitle: string;
  rows: Array<{ debt: Debt; remaining: number; principal: number; repaid: number }>;
  accounts: Account[];
  paymentsByDebt: Map<string, DebtPayment[]>;
  onPay: (debt: Debt, kind: DebtPayment["kind"]) => void;
  onEdit: (debt: Debt) => void;
  onRemove: (debt: Debt) => void;
}): ReactNode {
  if (rows.length === 0) return null;
  // v1.8.1 (P2): остатки разных валют НЕ складываются — итог показываем
  // только когда все открытые долги в одной валюте.
  const openRows = rows.filter((r) => !r.debt.isClosed);
  const currencies = new Set(openRows.map((r) => r.debt.currency));
  const total = currencies.size === 1 ? openRows.reduce((acc, r) => acc + r.remaining, 0) : null;
  return (
    <div className="rounded-xl bg-surface p-4 shadow-sm">
      <div className="mb-2 flex items-baseline justify-between">
        <div>
          <h3 className="text-sm font-semibold text-main">{title}</h3>
          <p className="text-[11px] text-muted">{subtitle}</p>
        </div>
        <p className="text-sm font-semibold tabular-nums text-main">
          {total !== null
            ? fmtMoney(total, [...currencies][0])
            : currencies.size > 1
              ? "несколько валют"
              : ""}
        </p>
      </div>
      <div className="space-y-2">
        {rows.map(({ debt, remaining, principal, repaid }) => {
          const acc = accounts.find((a) => a.id === debt.accountId);
          const list = paymentsByDebt.get(debt.id) ?? [];
          const percent = principal > 0 ? (repaid / principal) * 100 : 0;
          return (
            <div key={debt.id} className="rounded-lg bg-surface-2 p-3">
              <div className="mb-1 flex items-start justify-between">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-main">
                    {debt.counterparty}
                    {debt.isClosed && <span className="ml-2 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">закрыт</span>}
                    {!acc && <span className="ml-2 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">устный</span>}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {acc ? `${acc.icon} ${acc.name}` : "без счёта"}
                    {debt.dueDate ? ` · до ${debt.dueDate.slice(8, 10)}.${debt.dueDate.slice(5, 7)}.${debt.dueDate.slice(0, 4)}` : ""}
                    {debt.description ? ` · ${debt.description}` : ""}
                  </p>
                </div>
                <div className="flex shrink-0 gap-1">
                  <button onClick={() => onEdit(debt)} className="p-1 text-faint active:text-main" title="Редактировать">✏️</button>
                  <button onClick={() => onRemove(debt)} className="p-1 text-faint active:text-red-500" title="Удалить">🗑</button>
                </div>
              </div>
              <div className="flex items-baseline justify-between">
                <p className="text-sm font-semibold tabular-nums text-main">
                  Остаток: <span className={debt.isClosed ? "text-emerald-600" : ""}>{fmtMoney(remaining, debt.currency)}</span>
                </p>
                <p className="text-xs tabular-nums text-muted">из {fmtMoney(principal, debt.currency)}</p>
              </div>
              {!debt.isClosed && (
                <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-3">
                  <div className="h-full rounded-full bg-emerald-500" style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
                </div>
              )}
              {list.length > 0 && (
                <p className="mt-1 text-[11px] text-muted">
                  Движений: {list.length} (выплачено {fmtMoney(repaid, debt.currency)})
                </p>
              )}
              {!debt.isClosed && (
                <div className="mt-2 grid grid-cols-2 gap-2">
                  <button onClick={() => onPay(debt, "repayment")} className="rounded-lg bg-emerald-600 py-2 text-xs font-semibold text-white active:bg-emerald-700">
                    Погасить
                  </button>
                  <button onClick={() => onPay(debt, "increase")} className="rounded-lg bg-amber-600 py-2 text-xs font-semibold text-white active:bg-amber-700">
                    Увеличить долг
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function DebtDialog({
  open,
  onClose,
  debt,
  accounts,
  defaultCurrency,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  debt: Debt | null;
  accounts: Account[];
  /** Валюта по умолчанию для нового долга (базовая валюта семьи, v1.8.1). */
  defaultCurrency: string;
  onSaved: () => void;
}): ReactNode {
  const [direction, setDirection] = useState<Debt["direction"]>("i_owe");
  const [counterparty, setCounterparty] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("RUB");
  const [accountId, setAccountId] = useState<string>("null");
  const [dueDate, setDueDate] = useState("");
  const [description, setDescription] = useState("");
  const [createOpenTx, setCreateOpenTx] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // v1.8.1 (P1.6): системный «Назад» закрывает диалог до выхода из приложения.
  useBackClose(open, onClose);

  useEffect(() => {
    if (!open) return;
    setError("");
    setDirection(debt?.direction ?? "i_owe");
    setCounterparty(debt?.counterparty ?? "");
    setAmount(debt ? String(debt.principalMinor / 100) : "");
    setCurrency(debt?.currency ?? defaultCurrency);
    setAccountId(debt?.accountId ?? "null");
    setDueDate(debt?.dueDate ?? "");
    setDescription(debt?.description ?? "");
    setCreateOpenTx(true);
  }, [open, debt, defaultCurrency]);

  async function save(): Promise<void> {
    if (!counterparty.trim()) {
      setError("Введите имя человека или банка");
      return;
    }
    let principalMinor = 0;
    try {
      principalMinor = toMinor(amount);
    } catch {
      setError("Некорректная сумма");
      return;
    }
    if (principalMinor <= 0) {
      setError("Сумма должна быть положительной");
      return;
    }
    setSaving(true);
    try {
      const accountIdValue = accountId === "null" ? null : accountId;
      await saveDebt(
        {
          id: debt?.id,
          direction,
          counterparty: counterparty.trim(),
          principalMinor,
          currency,
          accountId: accountIdValue,
          dueDate: dueDate || null,
          description: description.trim(),
        },
        { createOpenTx: accountIdValue !== null && createOpenTx }, // v1.8.1 (P0.3): чекбокс реально работает
      );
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
        <h2 className="mb-3 text-lg font-semibold text-main">{debt ? "Редактировать долг" : "Новый долг"}</h2>
        <div className="mb-3 grid grid-cols-2 gap-2">
          {(
            [
              { v: "i_owe", label: "Я должен" },
              { v: "owed_to_me", label: "Мне должны" },
            ] as Array<{ v: Debt["direction"]; label: string }>
          ).map((o) => (
            <button
              key={o.v}
              onClick={() => setDirection(o.v)}
              className={`rounded-lg py-2.5 text-sm font-medium transition ${direction === o.v ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted active:bg-surface-3"}`}
            >
              {o.label}
            </button>
          ))}
        </div>
        <label className="mb-1 block text-xs font-medium text-muted">Кому / от кого</label>
        <input value={counterparty} onChange={(e) => setCounterparty(e.target.value)} placeholder="Иван / Банк" className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Сумма ({DIRECTION_LABELS[direction].toLowerCase()} — в {currency})</label>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="10000" className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm tabular-nums text-main focus:border-emerald-500 focus:outline-none" />
        {/* v1.8.1 (P2): выбор валюты долга (по умолчанию — базовая) */}
        <label className="mb-1 block text-xs font-medium text-muted">Валюта долга</label>
        <select value={currency} onChange={(e) => setCurrency(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none">
          {CURRENCIES.map((c) => (
            <option key={c.code} value={c.code}>
              {c.code} {c.symbol !== c.code ? `(${c.symbol})` : ""}
            </option>
          ))}
        </select>
        <label className="mb-1 block text-xs font-medium text-muted">Счёт (пусто = устный/наличный долг)</label>
        <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none">
          <option value="null">Без счёта (устный долг)</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>{a.icon} {a.name}</option>
          ))}
        </select>
        {debt === null && accountId !== "null" && (
          <label className="mb-3 flex items-center gap-2 text-xs text-main">
            <input type="checkbox" checked={createOpenTx} onChange={(e) => setCreateOpenTx(e.target.checked)} className="h-4 w-4 accent-emerald-600" />
            Создать стартовую операцию на счёте (получил/одолжил деньги)
          </label>
        )}
        <label className="mb-1 block text-xs font-medium text-muted">Дата возврата (необязательно)</label>
        <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Заметка</label>
        <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="под расписку" className="mb-2 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        {error && <p className="mb-2 text-xs font-medium text-red-600">{error}</p>}
        <div className="mt-3 flex gap-2">
          <button onClick={onClose} className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3">Отмена</button>
          <button onClick={() => void save()} disabled={saving} className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-60">Сохранить</button>
        </div>
      </div>
    </div>
  );
}

function PaymentDialog({
  open,
  debt,
  kind,
  onClose,
  onSaved,
}: {
  open: boolean;
  debt: Debt;
  kind: DebtPayment["kind"];
  onClose: () => void;
  onSaved: () => void;
}): ReactNode {
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(localTodayIso());
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!open) return;
    setAmount("");
    setDate(localTodayIso());
    setNote("");
    setError("");
  }, [open]);
  // v1.8.1 (P1.6): системный «Назад» закрывает диалог до выхода из приложения.
  useBackClose(open, onClose);

  async function save(): Promise<void> {
    let amountMinor = 0;
    try {
      amountMinor = toMinor(amount);
    } catch {
      setError("Некорректная сумма");
      return;
    }
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      setError("Сумма должна быть положительной");
      return;
    }
    setSaving(true);
    try {
      const r = await saveDebtPayment({ debtId: debt.id, kind, amountMinor, date, note: note.trim() });
      haptic();
      toast(kind === "repayment" ? `Платёж записан${r.tx ? " (операция создана)" : ""}` : `Долг увеличен${r.tx ? " (операция создана)" : ""}`, "success");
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
      <div className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-5 sm:rounded-2xl" onClick={(e) => e.stopPropagation()}>
        <h2 className="mb-1 text-lg font-semibold text-main">{kind === "repayment" ? "Погашение долга" : "Увеличение долга"}</h2>
        <p className="mb-3 text-xs text-muted">
          {debt.counterparty}
          {debt.accountId !== null ? " · будет создана операция на счёте" : " · устный долг: без операции"}
        </p>
        <label className="mb-1 block text-xs font-medium text-muted">Сумма ({debt.currency})</label>
        <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="5000" className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm tabular-nums text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Дата</label>
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="mb-3 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        <label className="mb-1 block text-xs font-medium text-muted">Заметка</label>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="частями" className="mb-2 w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none" />
        {error && <p className="mb-2 text-xs font-medium text-red-600">{error}</p>}
        <div className="mt-3 flex gap-2">
          <button onClick={onClose} className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3">Отмена</button>
          <button onClick={() => void save()} disabled={saving} className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-60">Сохранить</button>
        </div>
      </div>
    </div>
  );
}
