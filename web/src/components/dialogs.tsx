"use client";

/**
 * Диалоги v1.4.0: операция/шаблон, счёт, категория (с месячным лимитом →
 * Budget v2), повторяющаяся операция (RecurringRule v2).
 */
import { ReactNode, useEffect, useState } from "react";
import { Select } from "./ui";
import { confirmRequest } from "./feedback";
import { ACCOUNT_ICONS, FREQUENCY_LABELS, validateAccountName, validateCategoryName, validateCurrency, validateDate, todayIso } from "@/domain/format";
import { isoWeekday } from "@/domain/recurrence";
import { CURRENCIES, currencySymbol, toMinor, fromMinor } from "@/domain/money";
import {
  Account,
  Category,
  RecurringRule,
  Template,
} from "@/db/schema";
import {
  TxInput,
  budgetsForMonth,
  deleteTemplate,
  listAccounts,
  listCategories,
  listTemplates,
  saveAccount,
  saveCategory,
  saveRecurringRule,
  saveTemplate,
  saveTransaction,
  upsertBudget,
} from "@/db/repo";

const INPUT_CLS =
  "w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none";
const LABEL_CLS = "mb-1 block text-xs font-medium text-muted";

function currencyOptions(current: string) {
  const known = CURRENCIES.some((c) => c.code === current);
  return [
    ...CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} · ${c.symbol}`, hint: c.label })),
    ...(current && !known ? [{ value: current, label: current }] : []),
  ];
}

// ---------------------------------------------------------------------------
// Операция / шаблон
// ---------------------------------------------------------------------------

export interface TransactionDialogProps {
  open: boolean;
  onClose: () => void;
  transaction?: (TxInput & { id?: string }) | null;
  isTemplateMode?: boolean;
  defaultAccountId?: string | null;
  onSaved: () => void;
}

export function TransactionDialog({
  open,
  onClose,
  transaction,
  isTemplateMode = false,
  defaultAccountId = null,
  onSaved,
}: TransactionDialogProps): ReactNode {
  const [type, setType] = useState<"expense" | "income" | "transfer">("expense");
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState<string>("");
  const [accountToId, setAccountToId] = useState<string>("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("RUB");
  const [date, setDate] = useState(todayIso());
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    listAccounts()
      .then((items) => {
        setAccounts(items);
        setAccountId(
          (prev) => prev || (transaction ? transaction.accountId : defaultAccountId) || items[0]?.id || "",
        );
      })
      .catch(() => setAccounts([]));
    if (transaction) {
      setType(transaction.type);
      setCategoryId(transaction.categoryId ?? null);
      setAccountId(transaction.accountId ?? defaultAccountId ?? "");
      setAccountToId(transaction.toAccountId ?? "");
      setAmount(fromMinor(transaction.amountMinor).toString());
      setCurrency(transaction.currency || "RUB");
      setDate(transaction.date || todayIso());
      setDescription(transaction.description ?? "");
    } else {
      setType("expense");
      setCategoryId(null);
      setAccountId(defaultAccountId ?? "");
      setAccountToId("");
      setAmount("");
      setCurrency("RUB");
      setDate(todayIso());
      setDescription("");
    }
  }, [open, transaction, defaultAccountId]);

  useEffect(() => {
    if (!open || type === "transfer") return;
    listCategories({ type, activeOnly: true })
      .then((items) => {
        setCategories(items);
        setCategoryId((prev) => (prev && items.some((c) => c.id === prev) ? prev : items[0]?.id ?? null));
      })
      .catch(() => setCategories([]));
  }, [open, type]);

  if (!open) return null;

  const title = isTemplateMode
    ? transaction?.id
      ? "Редактировать шаблон"
      : "Новый шаблон"
    : transaction?.id
      ? type === "transfer"
        ? "Редактировать перевод"
        : "Редактировать операцию"
      : type === "transfer"
        ? "Новый перевод"
        : "Новая операция";

  async function onSave(): Promise<void> {
    setError("");
    let amountMinor: number;
    try {
      amountMinor = toMinor(amount);
    } catch {
      amountMinor = 0;
    }
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      setError("Сумма должна быть положительным числом");
      return;
    }
    if (type === "transfer") {
      if (!accountId || !accountToId) {
        setError("Выберите счёт списания и счёт зачисления");
        return;
      }
      if (accountId === accountToId) {
        setError("Счета должны быть разными");
        return;
      }
    } else if (!categoryId) {
      setError("Выберите категорию");
      return;
    }
    const effectiveDate = isTemplateMode ? todayIso() : date;
    if (!isTemplateMode) {
      const dateError = validateDate(effectiveDate);
      if (dateError) {
        setError(dateError);
        return;
      }
    }
    const currencyError = validateCurrency(currency.toUpperCase());
    if (currencyError) {
      setError(currencyError);
      return;
    }
    if (!accountId) {
      setError("Выберите счёт");
      return;
    }
    setSaving(true);
    try {
      if (isTemplateMode) {
        await saveTemplate({
          id: transaction?.id,
          type,
          amountMinor,
          currency: currency.toUpperCase(),
          accountId,
          toAccountId: type === "transfer" ? accountToId : null,
          categoryId: type === "transfer" ? null : categoryId,
          description: description.trim(),
        });
      } else {
        await saveTransaction(
          {
            type,
            amountMinor,
            currency: currency.toUpperCase(),
            accountId,
            toAccountId: type === "transfer" ? accountToId : null,
            categoryId: type === "transfer" ? null : categoryId,
            date: effectiveDate,
            description: description.trim(),
          },
          transaction?.id,
        );
      }
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-5 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-main">{title}</h2>
          <button onClick={onClose} className="text-faint active:text-muted">
            ✕
          </button>
        </div>
        <div className="space-y-3">
          <div className="flex gap-2">
            {(["expense", "income", "transfer"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setType(t)}
                className={`flex-1 rounded-lg py-2 text-sm font-medium ${
                  type === t
                    ? t === "expense"
                      ? "bg-red-500 text-white"
                      : t === "income"
                        ? "bg-emerald-600 text-white"
                        : "bg-sky-600 text-white"
                    : "bg-surface-2 text-muted"
                }`}
              >
                {t === "expense" ? "Расход" : t === "income" ? "Доход" : "Перевод"}
              </button>
            ))}
          </div>
          {type !== "transfer" && (
            <div>
              <label className={LABEL_CLS}>Категория</label>
              <Select
                value={categoryId ?? ""}
                onChange={(v) => setCategoryId(v === "" ? null : v)}
                placeholder="Выберите категорию"
                options={
                  categories.length === 0
                    ? [{ value: "", label: "Нет категорий" }]
                    : categories.map((c) => ({ value: c.id, label: c.name }))
                }
              />
            </div>
          )}
          <div className={type === "transfer" ? "flex gap-2" : ""}>
            <div className={type === "transfer" ? "flex-1" : "w-full"}>
              <label className={LABEL_CLS}>{type === "transfer" ? "Со счёта" : "Счёт"}</label>
              <Select
                value={accountId}
                onChange={setAccountId}
                options={
                  accounts.length === 0
                    ? [{ value: "", label: "Нет счетов" }]
                    : accounts.map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))
                }
              />
            </div>
            {type === "transfer" && (
              <div className="flex-1">
                <label className={LABEL_CLS}>На счёт</label>
                <Select
                  value={accountToId}
                  onChange={setAccountToId}
                  placeholder="Выберите счёт"
                  options={accounts
                    .filter((a) => a.id !== accountId)
                    .map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))}
                />
              </div>
            )}
          </div>
          <div>
            <label className={LABEL_CLS}>Сумма</label>
            <input
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="0.00"
              className={INPUT_CLS}
            />
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className={LABEL_CLS}>Валюта</label>
              <Select
                value={CURRENCIES.some((c) => c.code === currency) ? currency : currency || ""}
                onChange={(v) => v !== "" && setCurrency(v)}
                options={currencyOptions(currency)}
              />
            </div>
            {!isTemplateMode && (
              <div className="flex-1">
                <label className={LABEL_CLS}>Дата</label>
                <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={INPUT_CLS} />
              </div>
            )}
          </div>
          <div>
            <label className={LABEL_CLS}>Комментарий</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Необязательно"
              maxLength={500}
              className={INPUT_CLS}
            />
          </div>
          {error && <p className="text-sm font-medium text-red-600">{error}</p>}
          <div className="flex gap-2 pt-2">
            <button
              onClick={onClose}
              className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3"
            >
              Отмена
            </button>
            <button
              onClick={onSave}
              disabled={saving}
              className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:bg-surface-3"
            >
              {saving ? "Сохранение…" : "Сохранить"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Счёт
// ---------------------------------------------------------------------------

export function AccountDialog({
  open,
  onClose,
  account,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  account: Account | null;
  onSaved: () => void;
}): ReactNode {
  const [name, setName] = useState("");
  const [icon, setIcon] = useState("💳");
  const [initialBalance, setInitialBalance] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (account) {
      setName(account.name);
      setIcon(account.icon || "💳");
      setInitialBalance(fromMinor(account.initialBalanceMinor).toString());
      setIsActive(!account.isArchived);
    } else {
      setName("");
      setIcon("💳");
      setInitialBalance("");
      setIsActive(true);
    }
  }, [open, account]);

  if (!open) return null;

  async function onSave(): Promise<void> {
    setError("");
    const nameError = validateAccountName(name);
    if (nameError) {
      setError(nameError);
      return;
    }
    let initialBalanceMinor = 0;
    if (initialBalance) {
      try {
        initialBalanceMinor = toMinor(initialBalance);
      } catch {
        setError("Начальный баланс должен быть числом");
        return;
      }
    }
    setSaving(true);
    try {
      const all = await listAccounts(true);
      const duplicate = all.find((a) => a.name.trim().toLowerCase() === name.trim().toLowerCase());
      if (duplicate && (!account || account.id !== duplicate.id)) {
        setError(`Счёт с названием «${name}» уже существует`);
        return;
      }
      await saveAccount({
        id: account?.id,
        name: name.trim(),
        icon,
        initialBalanceMinor,
        isArchived: !isActive,
        currency: account?.currency,
      });
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-5 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-main">{account ? "Редактировать счёт" : "Новый счёт"}</h2>
          <button onClick={onClose} className="text-faint active:text-muted">
            ✕
          </button>
        </div>
        <div className="space-y-3">
          <div>
            <label className={LABEL_CLS}>Название</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Например, Карта Мира"
              maxLength={64}
              className={INPUT_CLS}
            />
          </div>
          <div>
            <label className={LABEL_CLS}>Иконка</label>
            <div className="flex flex-wrap gap-2">
              {ACCOUNT_ICONS.map((ic) => (
                <button
                  key={ic}
                  type="button"
                  onClick={() => setIcon(ic)}
                  className={`flex h-10 w-10 items-center justify-center rounded-lg text-xl ${
                    icon === ic
                      ? "bg-emerald-100 ring-2 ring-emerald-500 dark:bg-emerald-950/50"
                      : "bg-surface-2"
                  }`}
                >
                  {ic}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className={LABEL_CLS}>Начальный баланс</label>
            <input
              type="text"
              inputMode="decimal"
              value={initialBalance}
              onChange={(e) => setInitialBalance(e.target.value)}
              placeholder="0"
              className={INPUT_CLS}
            />
            <p className="mt-1 text-xs text-faint">Может быть отрицательным (долг по карте)</p>
          </div>
          <label className="flex items-center gap-2 text-sm text-main">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 rounded border-line-strong"
            />
            <span>Активен</span>
          </label>
          {error && <p className="text-sm font-medium text-red-600">{error}</p>}
          <div className="flex gap-2 pt-2">
            <button
              onClick={onClose}
              className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3"
            >
              Отмена
            </button>
            <button
              onClick={onSave}
              disabled={saving}
              className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:bg-surface-3"
            >
              {saving ? "Сохранение…" : "Сохранить"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Категория (+ месячный лимит → Budget v2)
// ---------------------------------------------------------------------------

export function CategoryDialog({
  open,
  onClose,
  category,
  monthKey,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  category: Category | null;
  monthKey: string;
  onSaved: () => void;
}): ReactNode {
  const [name, setName] = useState("");
  const [type, setType] = useState<"expense" | "income">("expense");
  const [limit, setLimit] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (category) {
      setName(category.name);
      setType(category.type === "income" ? "income" : "expense");
      budgetsForMonth(monthKey)
        .then((budgets) => {
          const b = budgets.find((x) => x.categoryId === category.id);
          setLimit(b ? fromMinor(b.amountMinor).toString() : "");
        })
        .catch(() => setLimit(""));
      setIsActive(!category.isArchived);
    } else {
      setName("");
      setType("expense");
      setLimit("");
      setIsActive(true);
    }
  }, [open, category, monthKey]);

  if (!open) return null;

  async function onSave(): Promise<void> {
    setError("");
    const nameError = validateCategoryName(name);
    if (nameError) {
      setError(nameError);
      return;
    }
    let limitMinor: number | null = null;
    if (limit) {
      try {
        limitMinor = toMinor(limit);
      } catch {
        setError("Лимит должен быть числом");
        return;
      }
      if (limitMinor < 0) {
        setError("Лимит не может быть отрицательным");
        return;
      }
    }
    setSaving(true);
    try {
      const all = await listCategories({ type, activeOnly: false });
      const duplicate = all.find((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase());
      if (duplicate && (!category || category.id !== duplicate.id)) {
        setError(`Категория "${name}" типа ${type} уже существует`);
        return;
      }
      const saved = await saveCategory({
        id: category?.id,
        name: name.trim(),
        type,
        isArchived: !isActive,
      });
      await upsertBudget(saved.id, monthKey, limitMinor);
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom w-full max-w-md rounded-t-2xl bg-surface p-5 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{category ? "Редактировать категорию" : "Новая категория"}</h2>
          <button onClick={onClose} className="text-faint active:text-main">
            ✕
          </button>
        </div>
        <div className="space-y-3">
          <div>
            <label className={LABEL_CLS}>Название</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Например, Продукты"
              maxLength={64}
              className={INPUT_CLS}
            />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setType("expense")}
              className={`flex-1 rounded-lg py-2 text-sm font-medium ${type === "expense" ? "bg-red-500 text-white" : "bg-surface-2 text-main"}`}
            >
              Расход
            </button>
            <button
              type="button"
              onClick={() => setType("income")}
              className={`flex-1 rounded-lg py-2 text-sm font-medium ${type === "income" ? "bg-emerald-600 text-white" : "bg-surface-2 text-main"}`}
            >
              Доход
            </button>
          </div>
          <div>
            <label className={LABEL_CLS}>Месячный лимит (0 = без лимита)</label>
            <input
              type="text"
              inputMode="decimal"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              placeholder="0"
              className={INPUT_CLS}
            />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 rounded border-line-strong"
            />
            <span>Активна</span>
          </label>
          {error && <p className="text-sm font-medium text-red-600">{error}</p>}
          <div className="flex gap-2 pt-2">
            <button
              onClick={onClose}
              className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
            >
              Отмена
            </button>
            <button
              onClick={onSave}
              disabled={saving}
              className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:bg-surface-3"
            >
              {saving ? "Сохранение…" : "Сохранить"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Повторяющаяся операция
// ---------------------------------------------------------------------------

export function RecurringDialog({
  open,
  onClose,
  recurring,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  recurring: RecurringRule | null;
  onSaved: () => void;
}): ReactNode {
  const [type, setType] = useState<"expense" | "income">("expense");
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountId, setAccountId] = useState("");
  const [amount, setAmount] = useState("");
  const [currency, setCurrency] = useState("RUB");
  const [frequency, setFrequency] = useState<"daily" | "weekly" | "monthly">("monthly");
  const [nextDate, setNextDate] = useState(todayIso());
  const [description, setDescription] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    listAccounts()
      .then((items) => {
        setAccounts(items);
        setAccountId(
          (prev) => prev || (recurring ? recurring.accountId : "") || items[0]?.id || "",
        );
      })
      .catch(() => setAccounts([]));
    if (recurring) {
      setType(recurring.type === "income" ? "income" : "expense");
      setCategoryId(recurring.categoryId ?? null);
      setAccountId(recurring.accountId);
      setAmount(fromMinor(recurring.amountMinor).toString());
      setCurrency(recurring.currency || "RUB");
      setFrequency(
        recurring.frequency === "daily" || recurring.frequency === "weekly" ? recurring.frequency : "monthly",
      );
      setNextDate(recurring.startDate);
      setDescription(recurring.description);
      setIsActive(!recurring.isPaused);
    } else {
      setType("expense");
      setCategoryId(null);
      setAccountId("");
      setAmount("");
      setCurrency("RUB");
      setFrequency("monthly");
      setNextDate(todayIso());
      setDescription("");
      setIsActive(true);
    }
  }, [open, recurring]);

  useEffect(() => {
    if (!open) return;
    listCategories({ type, activeOnly: true })
      .then((items) => {
        setCategories(items);
        setCategoryId((prev) => (prev && items.some((c) => c.id === prev) ? prev : items[0]?.id ?? null));
      })
      .catch(() => setCategories([]));
  }, [open, type]);

  if (!open) return null;

  async function onSave(): Promise<void> {
    setError("");
    let amountMinor: number;
    try {
      amountMinor = toMinor(amount);
    } catch {
      amountMinor = 0;
    }
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      setError("Сумма должна быть положительным числом");
      return;
    }
    if (!categoryId) {
      setError("Выберите категорию");
      return;
    }
    const dateError = validateDate(nextDate);
    if (dateError) {
      setError(dateError);
      return;
    }
    const currencyError = validateCurrency(currency.toUpperCase());
    if (currencyError) {
      setError(currencyError);
      return;
    }
    if (!accountId) {
      setError("Выберите счёт");
      return;
    }
    setSaving(true);
    try {
      await saveRecurringRule({
        id: recurring?.id,
        type,
        amountMinor,
        currency: currency.toUpperCase(),
        accountId,
        toAccountId: null,
        categoryId,
        description: description.trim(),
        frequency,
        interval: 1,
        daysOfWeek: frequency === "weekly" ? [isoWeekday(nextDate)] : null,
        dayOfMonth: frequency === "monthly" ? Number(nextDate.slice(8, 10)) : null,
        startDate: nextDate,
        isPaused: !isActive,
        // повторное сохранение не сбрасывает историю применения
        lastAppliedDate: recurring?.lastAppliedDate ?? null,
      });
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-5 sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-main">{recurring ? "Редактировать повтор" : "Новое повторяющееся"}</h2>
          <button onClick={onClose} className="text-faint active:text-muted">
            ✕
          </button>
        </div>
        <div className="space-y-3">
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setType("expense")}
              className={`flex-1 rounded-lg py-2 text-sm font-medium ${type === "expense" ? "bg-red-500 text-white" : "bg-surface-2 text-muted"}`}
            >
              Расход
            </button>
            <button
              type="button"
              onClick={() => setType("income")}
              className={`flex-1 rounded-lg py-2 text-sm font-medium ${type === "income" ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted"}`}
            >
              Доход
            </button>
          </div>
          <div>
            <label className={LABEL_CLS}>Категория</label>
            <Select
              value={categoryId ?? ""}
              onChange={(v) => setCategoryId(v === "" ? null : v)}
              placeholder="Выберите категорию"
              options={
                categories.length === 0
                  ? [{ value: "", label: "Нет категорий" }]
                  : categories.map((c) => ({ value: c.id, label: c.name }))
              }
            />
          </div>
          <div>
            <label className={LABEL_CLS}>Счёт</label>
            <Select
              value={accountId}
              onChange={setAccountId}
              options={
                accounts.length === 0
                  ? [{ value: "", label: "Нет счетов" }]
                  : accounts.map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))
              }
            />
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className={LABEL_CLS}>Сумма</label>
              <input
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
                className={INPUT_CLS}
              />
            </div>
            <div className="flex-1">
              <label className={LABEL_CLS}>Валюта</label>
              <Select
                value={CURRENCIES.some((c) => c.code === currency) ? currency : currency || ""}
                onChange={(v) => v !== "" && setCurrency(v)}
                options={currencyOptions(currency)}
              />
            </div>
          </div>
          <div className="flex gap-2">
            <div className="flex-1">
              <label className={LABEL_CLS}>Периодичность</label>
              <Select
                value={frequency}
                onChange={(v) => setFrequency(v as "daily" | "weekly" | "monthly")}
                options={(["daily", "weekly", "monthly"] as const).map((f) => ({
                  value: f,
                  label: FREQUENCY_LABELS[f],
                }))}
              />
            </div>
            <div className="flex-1">
              <label className={LABEL_CLS}>Следующая дата</label>
              <input type="date" value={nextDate} onChange={(e) => setNextDate(e.target.value)} className={INPUT_CLS} />
            </div>
          </div>
          <div>
            <label className={LABEL_CLS}>Комментарий</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Например, ЖКХ, подписка"
              maxLength={500}
              className={INPUT_CLS}
            />
          </div>
          <label className="flex items-center gap-2 text-sm text-main">
            <input
              type="checkbox"
              checked={isActive}
              onChange={(e) => setIsActive(e.target.checked)}
              className="h-4 w-4 rounded border-line-strong"
            />
            <span>Активно (создавать операции автоматически)</span>
          </label>
          <p className="text-xs text-faint">
            При каждом запуске приложения создаются все пропущенные операции до сегодняшнего дня.
          </p>
          {error && <p className="text-sm font-medium text-red-600">{error}</p>}
          <div className="flex gap-2 pt-2">
            <button
              onClick={onClose}
              className="flex-1 rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-muted active:bg-surface-3"
            >
              Отмена
            </button>
            <button
              onClick={onSave}
              disabled={saving}
              className="flex-1 rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:bg-surface-3"
            >
              {saving ? "Сохранение…" : "Сохранить"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Шаблон: применение (быстрая операция) — используется в TemplatesTab
// ---------------------------------------------------------------------------

export async function applyTemplate(t: Template, fallbackAccountId: string | null): Promise<void> {
  await saveTransaction({
    type: t.type,
    amountMinor: t.amountMinor,
    currency: t.currency,
    accountId: t.accountId || fallbackAccountId || "",
    toAccountId: t.type === "transfer" ? t.toAccountId : null,
    categoryId: t.categoryId,
    date: todayIso(),
    description: t.description,
  });
}

export { deleteTemplate, listTemplates };
export type { Template };
