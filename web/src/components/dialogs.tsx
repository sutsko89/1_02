"use client";

/**
 * Диалоги v1.5: операция/шаблон (переводы с комиссией + теги, T1.1/T1.2),
 * счёт, категория (иконка/цвет из lucide-палитры T1.2 + лимит с rollover T1.5),
 * повторяющаяся операция (T1.4: yearly, interval, daysOfWeek, конец месяца).
 */
import { ReactNode, useEffect, useRef, useState } from "react";
import { useBackClose } from "@/domain/back-close";
import { Select } from "./ui";
import { confirmRequest } from "./feedback";
import { FREQUENCY_LABELS, validateAccountName, validateCategoryName, validateCurrency, validateDate, todayIso, ACCOUNT_ICONS } from "@/domain/format";
import { CATEGORY_COLORS, CATEGORY_ICONS, categoryIcon } from "@/domain/category-visuals";
import { pickRate } from "@/domain/rates";
import { evaluateExpression } from "@/domain/calc";
import { CURRENCIES, toMinor, fromMinor } from "@/domain/money";
import { haptic } from "@/domain/preferences";
import { isoWeekday } from "@/domain/recurrence";
import { Account, Category, RecurringRule, Tag, Template } from "@/db/schema";
import {
  TxInput,
  budgetsForMonth,
  deleteTemplate,
  listAccounts,
  listCategories,
  listExchangeRates,
  listTags,
  listTemplates,
  saveAccount,
  saveCategory,
  saveRecurringRule,
  saveTag,
  saveTemplate,
  saveTransaction,
  upsertBudget,
} from "@/db/repo";
import { loadFamilySettings } from "@/db/db";

const INPUT_CLS =
  "w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none";
const LABEL_CLS = "mb-1 block text-xs font-medium text-muted";

/**
 * v2.1.3 (W-4): типы счёта схемы v2 в UI AccountDialog. Подсказка объясняет
 * эффект: общий баланс «Обзора» учитывает только cash/debit с includeInTotal
 * (domain/overview.ts), счёт-копилка для целей — только savings (GoalsTab).
 */
const ACCOUNT_TYPE_OPTIONS: Array<{ value: Account["type"]; label: string; hint: string }> = [
  { value: "debit", label: "Дебетовая карта", hint: "Обычный счёт — входит в общий баланс «Обзора»" },
  { value: "cash", label: "Наличные", hint: "Наличные деньги — входит в общий баланс «Обзора»" },
  { value: "credit", label: "Кредитная карта", hint: "Кредитка — не входит в общий баланс «Обзора»" },
  { value: "savings", label: "Накопления", hint: "Копилка для целей; не входит в общий баланс «Обзора»" },
  { value: "debt", label: "Долг", hint: "Долг/рассрочка — не входит в общий баланс «Обзора»" },
];

function currencyOptions(current: string) {
  const known = CURRENCIES.some((c) => c.code === current);
  return [
    ...CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} · ${c.symbol}`, hint: c.label })),
    ...(current && !known ? [{ value: current, label: current }] : []),
  ];
}

/**
 * Курс из сохранённых ExchangeRate (manual > auto, прямая/обратная пара).
 * Возвращает null, если курса нет — вызывающий код предупреждает об 1:1,
 * вместо молчаливой конвертации (v1.5.1).
 */
async function lookupRate(from: string, to: string): Promise<number | null> {
  if (from === to) return 1;
  // v2.1.2 (P1 ревью v2.1.1): listExchangeRates() отбрасывает tombstones —
  // удалённый ручной курс раньше «побеждал» в pickRate (manual > auto),
  // пока у пары жив авто-курс.
  const rates = await listExchangeRates();
  return pickRate(rates, from, to);
}

function getStoreDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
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
  const [toAmount, setToAmount] = useState("");
  const [rateMissing, setRateMissing] = useState(false);
  const [fee, setFee] = useState("");
  const [currency, setCurrency] = useState("RUB");
  const [date, setDate] = useState(todayIso());
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState<Tag[]>([]);
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [newTagName, setNewTagName] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // v1.6.1: ручная правка «Суммы зачисления» не затирается авторасчётом,
  // пока сумма списания (и курс) не изменились.
  const toAmountTouchedRef = useRef(false);
  const lastAutoRef = useRef<{ amountMinor: number; rate: number } | null>(null);

  const accById = new Map(accounts.map((a) => [a.id, a]));
  const fromAcc = accById.get(accountId);
  const toAcc = accById.get(accountToId);
  const crossCurrency = type === "transfer" && fromAcc && toAcc && fromAcc.currency !== toAcc.currency;

  useEffect(() => {
    if (!open) return;
    setError("");
    setRateMissing(false);
    toAmountTouchedRef.current = false;
    lastAutoRef.current = null;
    listAccounts()
      .then((items) => {
        setAccounts(items);
        setAccountId(
          (prev) => prev || (transaction ? transaction.accountId : defaultAccountId) || items[0]?.id || "",
        );
      })
      .catch(() => setAccounts([]));
    listTags().then(setTags).catch(() => setTags([]));
    if (transaction) {
      setType(transaction.type);
      setCategoryId(transaction.categoryId ?? null);
      setAccountId(transaction.accountId ?? defaultAccountId ?? "");
      setAccountToId(transaction.toAccountId ?? "");
      setAmount(fromMinor(transaction.amountMinor).toString());
      setToAmount(transaction.toAmountMinor != null ? fromMinor(transaction.toAmountMinor).toString() : "");
      setFee(transaction.feeMinor ? fromMinor(transaction.feeMinor).toString() : "");
      setCurrency(transaction.currency || "RUB");
      setDate(transaction.date || todayIso());
      setDescription(transaction.description ?? "");
      setSelectedTagIds(transaction.tagIds ?? []);
    } else {
      setType("expense");
      setCategoryId(null);
      setAccountId(defaultAccountId ?? "");
      setAccountToId("");
      setAmount("");
      setToAmount("");
      setFee("");
      // v2.1.2 (P1 ревью v2.1.1): дефолт валюты новой операции — baseCurrency
      // семьи, а не захардкоженный «RUB» (в семье с базой USD/EUR операция
      // раньше открывалась в RUB и уходила в чужую валюту).
      try {
        void loadFamilySettings(getStoreDb())
          .then((fs) => setCurrency(fs.baseCurrency || "RUB"))
          .catch(() => undefined);
      } catch {
        // БД не открыта — остаётся дефолтная валюта состояния
      }
      setDate(todayIso());
      setDescription("");
      setSelectedTagIds([]);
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

  // Авторасчёт суммы зачисления по курсу при смене валют/суммы (T1.1.1).
  useEffect(() => {
    if (!open || type !== "transfer" || !crossCurrency || !fromAcc || !toAcc) return;
    let cancelled = false;
    void (async () => {
      const rateOrNull = await lookupRate(fromAcc.currency, toAcc.currency);
      if (cancelled) return;
      setRateMissing(rateOrNull === null); // v1.5.1: явное предупреждение вместо молчаливого 1:1
      const rate = rateOrNull ?? 1;
      let amountMinor = 0;
      try {
        amountMinor = toMinor(amount);
      } catch {
        amountMinor = 0;
      }
      // v1.6.1 (баг v1.6.0): комментарий обещал «не затирать ручную правку»,
      // но setToAmount перезаписывал всегда. Теперь: если пользователь правил
      // поле вручную и сумма списания + курс не изменились — не трогаем.
      if (
        toAmountTouchedRef.current &&
        lastAutoRef.current &&
        lastAutoRef.current.amountMinor === amountMinor &&
        lastAutoRef.current.rate === rate
      ) {
        return;
      }
      toAmountTouchedRef.current = false;
      lastAutoRef.current = { amountMinor, rate };
      setToAmount(amountMinor > 0 ? fromMinor(Math.round(amountMinor * rate)).toString() : "");
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, type, crossCurrency, accountId, accountToId, amount]);

  // v1.6.1: Android Back закрывает открытый диалог до выхода из приложения.
  useBackClose(open, onClose);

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

  function addNewTag(): void {
    const name = newTagName.trim().replace(/^#+/, "");
    if (!name) return;
    void (async () => {
      try {
        const tag = await saveTag({ name });
        setTags((prev) => [...prev.filter((t) => t.id !== tag.id), tag].sort((a, b) => a.name.localeCompare(b.name)));
        setSelectedTagIds((prev) => [...new Set([...prev, tag.id])]);
        setNewTagName("");
      } catch (e) {
        setError(e instanceof Error ? e.message : "Не удалось создать тег");
      }
    })();
  }

  async function onSave(): Promise<void> {
    setError("");
    // Сумма: поддерживаем выражения калькулятора (125+89*2) — T1.3.
    let amountMinor: number;
    const calc = evaluateExpression(amount);
    if (calc.ok && calc.value != null) {
      // v2.1.2 (P2): значение калькулятора может быть в научной нотации
      // (1e-7, 1e+21) — toMinor на такой строке бросает «Некорректная сумма».
      // Ловим и показываем понятную ошибку вместо необработанного исключения.
      try {
        amountMinor = toMinor(String(calc.value));
      } catch {
        setError("Сумма вне допустимого диапазона (научная нотация)");
        return;
      }
    } else {
      try {
        amountMinor = toMinor(amount);
      } catch {
        amountMinor = 0;
      }
    }
    if (!Number.isFinite(amountMinor) || amountMinor <= 0) {
      setError(calc.ok ? "Сумма должна быть положительным числом" : calc.error || "Сумма должна быть положительным числом");
      return;
    }
    let feeMinor = 0;
    let toAmountMinor: number | null = null;
    if (type === "transfer") {
      try {
        feeMinor = fee ? toMinor(fee) : 0;
      } catch {
        setError("Комиссия должна быть числом");
        return;
      }
      if (feeMinor < 0) {
        setError("Комиссия не может быть отрицательной");
        return;
      }
      if (crossCurrency && toAmount) {
        try {
          toAmountMinor = toMinor(toAmount);
        } catch {
          setError("Сумма зачисления должна быть числом");
          return;
        }
        if (toAmountMinor <= 0) {
          setError("Сумма зачисления должна быть положительной");
          return;
        }
      }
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
            // v2.1.2 (P1 ревью v2.1.1): для перевода валюта ВСЕГДА берётся из
            // счёта списания — раньше сохранялось значение селектора «currency»,
            // которое могло не совпадать с валютой счёта (искажение баланса
            // и аналитики).
            currency: type === "transfer" ? fromAcc?.currency ?? currency.toUpperCase() : currency.toUpperCase(),
            accountId,
            toAccountId: type === "transfer" ? accountToId : null,
            toAmountMinor: type === "transfer" ? toAmountMinor : null,
            feeMinor: type === "transfer" ? feeMinor : 0,
            categoryId: type === "transfer" ? null : categoryId,
            date: effectiveDate,
            description: description.trim(),
            tagIds: selectedTagIds,
          },
          transaction?.id,
        );
      }
      haptic();
      onSaved();
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
    }
  }

  const tagToggle = (id: string): void =>
    setSelectedTagIds((prev) => (prev.includes(id) ? prev.filter((t) => t !== id) : [...prev, id]));

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 sm:items-center" onClick={onClose}>
      <div
        className="safe-bottom max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-5 sm:rounded-2xl"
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
          <div className="flex gap-2">
            <div className="flex-1">
              <label className={LABEL_CLS}>Сумма{crossCurrency && " списания"}</label>
              <input
                type="text"
                inputMode="decimal"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="0.00"
                className={INPUT_CLS}
              />
            </div>
            {crossCurrency && (
              <div className="flex-1">
                <label className={LABEL_CLS}>Сумма зачисления ({toAcc?.currency})</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={toAmount}
                  onChange={(e) => {
                    toAmountTouchedRef.current = true;
                    setToAmount(e.target.value);
                  }}
                  placeholder="авто по курсу"
                  className={INPUT_CLS}
                />
                {rateMissing && (
                  <p className="mt-1 text-xs font-medium text-amber-600 dark:text-amber-400">
                    Курса нет — авторасчёт 1:1. Задайте курс в разделе «Валюты» (T3.6)
                  </p>
                )}
              </div>
            )}
          </div>
          {type === "transfer" && (
            <div className="flex gap-2">
              <div className="flex-1">
                <label className={LABEL_CLS}>Комиссия (в валюте списания)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={fee}
                  onChange={(e) => setFee(e.target.value)}
                  placeholder="0"
                  className={INPUT_CLS}
                />
              </div>
              <div className="flex-1">
                <label className={LABEL_CLS}>Валюта списания</label>
                <Select
                  value={CURRENCIES.some((c) => c.code === currency) ? currency : currency || ""}
                  onChange={(v) => v !== "" && setCurrency(v)}
                  options={currencyOptions(currency)}
                />
              </div>
            </div>
          )}
          {type !== "transfer" && (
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
          )}
          {/* Теги (T1.2.4): чипы с мультивыбором + создание на лету */}
          {type !== "transfer" || !isTemplateMode ? (
            <div>
              <label className={LABEL_CLS}>Теги</label>
              <div className="flex flex-wrap gap-1.5">
                {tags.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => tagToggle(t.id)}
                    className={`rounded-full px-2.5 py-1 text-xs font-medium transition ${
                      selectedTagIds.includes(t.id)
                        ? "bg-emerald-600 text-white"
                        : "bg-surface-2 text-muted active:bg-surface-3"
                    }`}
                    style={selectedTagIds.includes(t.id) ? { backgroundColor: t.color } : undefined}
                  >
                    #{t.name}
                  </button>
                ))}
                {tags.length === 0 && <span className="text-xs text-faint">Теги ещё не созданы</span>}
              </div>
              <div className="mt-2 flex gap-2">
                <input
                  type="text"
                  value={newTagName}
                  onChange={(e) => setNewTagName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addNewTag();
                    }
                  }}
                  placeholder="Новый тег"
                  maxLength={32}
                  className="flex-1 rounded-lg border border-line-strong bg-surface px-3 py-1.5 text-sm text-main focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={addNewTag}
                  className="rounded-lg bg-surface-2 px-3 py-1.5 text-sm font-medium text-main active:bg-surface-3"
                >
                  + Тег
                </button>
              </div>
            </div>
          ) : null}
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
// Пикеры иконки/цвета категории (T1.2.1)
// ---------------------------------------------------------------------------

export function IconColorPicker({
  icon,
  color,
  onChange,
}: {
  icon: string;
  color: string;
  onChange: (icon: string, color: string) => void;
}): ReactNode {
  const [tab, setTab] = useState<"icon" | "color" | null>(null);
  return (
    <div>
      <label className={LABEL_CLS}>Иконка и цвет</label>
      <div className="flex items-center gap-3">
        <div
          className="flex h-11 w-11 items-center justify-center rounded-xl"
          style={{ backgroundColor: `${color}22`, color }}
        >
          {(() => {
            const Icon = categoryIcon(icon);
            return Icon ? <Icon size={22} /> : <span className="text-sm">?</span>;
          })()}
        </div>
        <button
          type="button"
          onClick={() => setTab(tab === "icon" ? null : "icon")}
          className="rounded-lg bg-surface-2 px-3 py-2 text-xs font-medium text-main active:bg-surface-3"
        >
          Иконка
        </button>
        <button
          type="button"
          onClick={() => setTab(tab === "color" ? null : "color")}
          className="rounded-lg bg-surface-2 px-3 py-2 text-xs font-medium text-main active:bg-surface-3"
        >
          Цвет
        </button>
      </div>
      {tab === "icon" && (
        <div className="mt-2 grid max-h-44 grid-cols-6 gap-1.5 overflow-y-auto rounded-xl bg-surface-2 p-2">
          {CATEGORY_ICONS.map(({ key, icon: Icon }) => (
            <button
              key={key}
              type="button"
              onClick={() => onChange(key, color)}
              className={`flex h-10 items-center justify-center rounded-lg transition ${
                icon === key ? "bg-emerald-600 text-white" : "bg-surface text-muted active:bg-surface-3"
              }`}
            >
              <Icon size={18} />
            </button>
          ))}
        </div>
      )}
      {tab === "color" && (
        <div className="mt-2 grid grid-cols-8 gap-1.5 rounded-xl bg-surface-2 p-2">
          {CATEGORY_COLORS.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => onChange(icon, c)}
              className={`h-8 rounded-lg transition ${color === c ? "ring-2 ring-emerald-500 ring-offset-1" : ""}`}
              style={{ backgroundColor: c }}
              aria-label={c}
            />
          ))}
        </div>
      )}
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
  // v2.1.3 (W-4): тип счёта в UI (cash/debit/credit/savings/debt — схема v2).
  // «Накопления» — счёт-копилка для целей (GoalsTab фильтрует a.type === "savings"),
  // savings/credit/debt не входят в общий баланс «Обзора» (overview.ts).
  const [accountType, setAccountType] = useState<Account["type"]>("debit");
  const [initialBalance, setInitialBalance] = useState("");
  const [isActive, setIsActive] = useState(true);
  const [visibility, setVisibility] = useState<"shared" | "personal">("shared");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (account) {
      setName(account.name);
      setIcon(account.icon || "💳");
      // v2.1.3 (W-4): миграционный дефолт debit — у счетов, созданных до
      // появления типа в UI (или пришедших из старых бэкапов без type), поле
      // может быть undefined; показываем и сохраняем «Дебетовая» вместо пустоты.
      setAccountType(account.type ?? "debit");
      setInitialBalance(fromMinor(account.initialBalanceMinor).toString());
      setIsActive(!account.isArchived);
      setVisibility(account.visibility ?? "shared");
    } else {
      setName("");
      setIcon("💳");
      setAccountType("debit");
      setInitialBalance("");
      setIsActive(true);
      setVisibility("shared");
    }
  }, [open, account]);

  // v1.6.1: Android Back закрывает открытый диалог до выхода из приложения.
  useBackClose(open, onClose);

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
        // v2.1.3 (W-4): тип сохраняется всегда — редактирование счёта без типа
        // больше не «приклеивает» его к дефолту молча: берём выбранное в диалоге
        // (для legacy-счетов это миграционный debit).
        type: accountType,
        initialBalanceMinor,
        isArchived: !isActive,
        currency: account?.currency,
        visibility,
      });
      haptic();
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
            <label className={LABEL_CLS}>Тип счёта</label>
            <div className="grid grid-cols-2 gap-2">
              {ACCOUNT_TYPE_OPTIONS.map((o) => (
                <button
                  key={o.value}
                  type="button"
                  onClick={() => setAccountType(o.value)}
                  className={`rounded-lg py-2 text-sm font-medium transition ${
                    accountType === o.value
                      ? "bg-emerald-600 text-white"
                      : "bg-surface-2 text-muted active:bg-surface-3"
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
            <p className="mt-1 text-[11px] text-faint">
              {/* v2.1.3 (W-4): подсказка объясняет, на что влияет тип */}
              {ACCOUNT_TYPE_OPTIONS.find((o) => o.value === accountType)?.hint}
            </p>
          </div>
          <div>
            <label className={LABEL_CLS}>Видимость счёта (T2.4)</label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setVisibility("shared")}
                className={`rounded-lg py-2 text-sm font-medium transition ${
                  visibility === "shared" ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted active:bg-surface-3"
                }`}
              >
                Общий — видит вся семья
              </button>
              <button
                type="button"
                onClick={() => setVisibility("personal")}
                className={`rounded-lg py-2 text-sm font-medium transition ${
                  visibility === "personal" ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted active:bg-surface-3"
                }`}
              >
                Личный — только я
              </button>
            </div>
            <p className="mt-1 text-[11px] text-faint">
              Личные счета скрыты у других участников (фильтр «Общие и мои» по умолчанию). Смена участника — в Настройках.
            </p>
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
// Категория (+ месячный лимит → Budget v2, rollover T1.5)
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
  const [icon, setIcon] = useState("Other");
  const [color, setColor] = useState(CATEGORY_COLORS[0]);
  const [limit, setLimit] = useState("");
  const [rollover, setRollover] = useState(false);
  const [isActive, setIsActive] = useState(true);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (category) {
      setName(category.name);
      setType(category.type === "income" ? "income" : "expense");
      setIcon(category.icon || "Other");
      setColor(category.color || CATEGORY_COLORS[0]);
      budgetsForMonth(monthKey)
        .then((budgets) => {
          const b = budgets.find((x) => x.categoryId === category.id);
          setLimit(b ? fromMinor(b.amountMinor).toString() : "");
          setRollover(b?.rolloverEnabled ?? false);
        })
        .catch(() => setLimit(""));
      setIsActive(!category.isArchived);
    } else {
      setName("");
      setType("expense");
      setIcon("Other");
      setColor(CATEGORY_COLORS[0]);
      setLimit("");
      setRollover(false);
      setIsActive(true);
    }
  }, [open, category, monthKey]);

  // v1.6.1: Android Back закрывает открытый диалог до выхода из приложения.
  useBackClose(open, onClose);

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
        icon,
        color,
        isArchived: !isActive,
      });
      await upsertBudget(saved.id, monthKey, limitMinor, { rolloverEnabled: rollover });
      haptic();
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
          <IconColorPicker
            icon={icon}
            color={color}
            onChange={(i, c) => {
              setIcon(i);
              setColor(c);
            }}
          />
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
            {type === "expense" && (
              <label className="mt-2 flex items-center gap-2 text-sm text-main">
                <input
                  type="checkbox"
                  checked={rollover}
                  onChange={(e) => setRollover(e.target.checked)}
                  className="h-4 w-4 rounded border-line-strong"
                />
                <span>Переносить остаток/перерасход на следующий период</span>
              </label>
            )}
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
// Повторяющаяся операция (T1.4: yearly, interval, дни недели, конец месяца)
// ---------------------------------------------------------------------------

const WEEKDAY_LABELS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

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
  const [frequency, setFrequency] = useState<"daily" | "weekly" | "monthly" | "yearly">("monthly");
  const [interval, setIntervalValue] = useState("1");
  const [daysOfWeek, setDaysOfWeek] = useState<number[]>([]);
  const [dayOfMonth, setDayOfMonth] = useState("1");
  const [endDate, setEndDate] = useState("");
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
        setAccountId((prev) => prev || (recurring ? recurring.accountId : "") || items[0]?.id || "");
      })
      .catch(() => setAccounts([]));
    if (recurring) {
      setType(recurring.type === "income" ? "income" : "expense");
      setCategoryId(recurring.categoryId ?? null);
      setAccountId(recurring.accountId);
      setAmount(fromMinor(recurring.amountMinor).toString());
      setCurrency(recurring.currency || "RUB");
      setFrequency(recurring.frequency);
      setIntervalValue(String(recurring.interval || 1));
      setDaysOfWeek(recurring.daysOfWeek ?? []);
      setDayOfMonth(recurring.dayOfMonth != null ? String(recurring.dayOfMonth) : "1");
      setEndDate(recurring.endDate ?? "");
      setNextDate(recurring.startDate);
      setDescription(recurring.description);
      setIsActive(!recurring.isPaused);
    } else {
      setType("expense");
      setCategoryId(null);
      setAccountId("");
      setAmount("");
      // v2.1.2 (P1 ревью v2.1.1): дефолт валюты нового повтора — baseCurrency
      // семьи, а не захардкоженный «RUB».
      try {
        void loadFamilySettings(getStoreDb())
          .then((fs) => setCurrency(fs.baseCurrency || "RUB"))
          .catch(() => undefined);
      } catch {
        // БД не открыта — остаётся дефолтная валюта состояния
      }
      setFrequency("monthly");
      setIntervalValue("1");
      setDaysOfWeek([]);
      setDayOfMonth("1");
      setEndDate("");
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

  // v1.6.1: Android Back закрывает открытый диалог до выхода из приложения.
  useBackClose(open, onClose);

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
    const intervalNum = Math.max(1, Math.min(52, Number(interval) || 1));
    let days: number[] | null = null;
    let dom: number | null = null;
    if (frequency === "weekly") {
      days = daysOfWeek.length > 0 ? [...daysOfWeek].sort((a, b) => a - b) : [isoWeekday(nextDate)];
    } else if (frequency === "monthly") {
      const parsed = Number(dayOfMonth);
      // v1.5.1: схема v2 допускает 1..31 (раньше диалог клампил к 28);
      // клампинг к длине месяца делает nextOccurrence (31 → 28/29/30).
      dom = parsed === -1 ? -1 : Math.min(Math.max(parsed, 1), 31);
    }
    if (endDate) {
      const endDateError = validateDate(endDate);
      if (endDateError) {
        setError(endDateError);
        return;
      }
      if (endDate < nextDate) {
        setError("Дата окончания раньше следующего платежа");
        return;
      }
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
        interval: intervalNum,
        daysOfWeek: days,
        dayOfMonth: dom,
        startDate: nextDate,
        endDate: endDate || null,
        isPaused: !isActive,
        // повторное сохранение не сбрасывает историю применения
        lastAppliedDate: recurring?.lastAppliedDate ?? null,
      });
      haptic();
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
                onChange={(v) => setFrequency(v as "daily" | "weekly" | "monthly" | "yearly")}
                options={(["daily", "weekly", "monthly", "yearly"] as const).map((f) => ({
                  value: f,
                  label: FREQUENCY_LABELS[f],
                }))}
              />
            </div>
            <div className="flex-1">
              <label className={LABEL_CLS}>Каждые N (интервал)</label>
              <input
                type="number"
                min={1}
                max={52}
                value={interval}
                onChange={(e) => setIntervalValue(e.target.value)}
                className={INPUT_CLS}
              />
            </div>
          </div>
          {frequency === "weekly" && (
            <div>
              <label className={LABEL_CLS}>Дни недели (1=Пн … 7=Вс)</label>
              <div className="flex gap-1.5">
                {WEEKDAY_LABELS.map((label, i) => {
                  const day = i + 1;
                  const on = daysOfWeek.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      onClick={() =>
                        setDaysOfWeek((prev) => (on ? prev.filter((d) => d !== day) : [...prev, day].sort((a, b) => a - b)))
                      }
                      className={`flex-1 rounded-lg py-2 text-xs font-medium ${
                        on ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {frequency === "monthly" && (
            <div>
              <label className={LABEL_CLS}>День месяца (−1 = последний день)</label>
              <Select
                value={dayOfMonth}
                onChange={(v) => setDayOfMonth(v)}
                options={[
                  { value: "-1", label: "Последний день месяца" },
                  ...Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: `${i + 1}-е число` })),
                ]}
              />
              <p className="mt-1 text-xs text-faint">31-е число клампится к длине месяца (28/29/30)</p>
            </div>
          )}
          {frequency === "yearly" && (
            <p className="text-xs text-faint">
              Ежегодно: месяц и день берутся из «Следующей даты» (29 февраля → 28 февраля в невисокосный год).
            </p>
          )}
          <div>
            <label className={LABEL_CLS}>Следующая дата</label>
            <input type="date" value={nextDate} onChange={(e) => setNextDate(e.target.value)} className={INPUT_CLS} />
          </div>
          <div>
            <label className={LABEL_CLS}>Дата окончания (необязательно)</label>
            <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={INPUT_CLS} />
            <p className="mt-1 text-xs text-faint">После этой даты операции создаваться не будут</p>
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
            При каждом запуске создаются все пропущенные операции до сегодняшнего дня. При &gt; 100 накопленных —
            приложение запросит подтверждение.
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
  const accountId = t.accountId || fallbackAccountId || "";
  // v2.1.3 (W-1): guard против молчаливой битой записи — Transaction.accountId
  // обязателен по схеме v2 (непустая ссылка), а saveTransaction пустой accountId
  // расхода/дохода не валидирует. Раньше шторка «По шаблону» проверяла это
  // до вызова только у себя — применённый из другого места шаблон без счёта
  // сохранял операцию с accountId="".
  if (!accountId) {
    throw new Error("У шаблона не указан счёт — выберите счёт в фильтре счетов или укажите счёт в шаблоне");
  }
  let currency = t.currency;
  let toAmountMinor: number | null = null;
  if (t.type === "transfer") {
    // v2.1.2 (P1 ревью v2.1.1): шаблон перевода больше не теряет счёт
    // зачисления и не сохраняет валюту шаблона вместо валюты счёта списания.
    const accounts = await listAccounts();
    const fromAcc = accounts.find((a) => a.id === accountId);
    if (!fromAcc) {
      throw new Error("Счёт списания шаблона не найден — задайте счёт в шаблоне или в фильтре счетов");
    }
    const toAcc = t.toAccountId ? accounts.find((a) => a.id === t.toAccountId) : undefined;
    if (!toAcc) {
      throw new Error("В шаблоне перевода нет счёта зачисления — откройте шаблон и укажите его");
    }
    currency = fromAcc.currency;
    if (fromAcc.currency !== toAcc.currency) {
      // Кросс-валютный перевод: сумма зачисления строго по курсу.
      // Курса нет — ЯВНАЯ ошибка вместо молчаливой конвертации 1:1:
      // пользователь задаст курс в разделе «Валюты» или применит шаблон
      // через диалог перевода.
      const rate = pickRate(await listExchangeRates(), fromAcc.currency, toAcc.currency);
      if (rate === null || !Number.isFinite(rate) || rate <= 0) {
        throw new Error(
          `Курса ${fromAcc.currency} → ${toAcc.currency} нет — задайте его в разделе «Валюты» или примените шаблон через диалог перевода`,
        );
      }
      toAmountMinor = Math.round(t.amountMinor * rate);
    }
  }
  await saveTransaction({
    type: t.type,
    amountMinor: t.amountMinor,
    currency,
    accountId,
    toAccountId: t.type === "transfer" ? t.toAccountId : null,
    toAmountMinor,
    categoryId: t.categoryId,
    date: todayIso(),
    description: t.description,
  });
}

export { deleteTemplate, listTemplates };
export type { Template };
