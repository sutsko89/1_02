"use client";

/**
 * Быстрый ввод «+» за 2 тапа (T1.3): переключатель Расход/Доход/Перевод,
 * сетка категорий 4×N (по частоте за 30 дней), клавиатура-калькулятор
 * (0–9, ",", ⌫, + − × ÷ =, Сохранить), пилюли [Счёт][Дата][Комментарий][Теги],
 * автоподстановка счёта (lastUsedAccountByType) и подсказка категории
 * по словам комментария (последние 500 операций).
 */
import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Select } from "./ui";
import { useBackClose } from "@/domain/back-close";
import { confirmRequest, toast } from "./feedback";
import { categoryIcon } from "@/domain/category-visuals";
import { evaluateExpression } from "@/domain/calc";
import { suggestCategory } from "@/domain/suggest";
import { toMinor, fromMinor } from "@/domain/money";
import { haptic, fmtMoney } from "@/domain/preferences";
import { dayLabel, localIso, todayIso } from "@/domain/format";
import { pickRate } from "@/domain/rates";
import { Account, Category, Tag, Transaction } from "@/db/schema";
import {
  listAccounts,
  listCategories,
  listExchangeRates,
  listTags,
  listTransactions,
  saveLastUsedAccount,
  saveTransaction,
} from "@/db/repo";
import { loadLocalSettings } from "@/db/db";

type QuickType = "expense" | "income" | "transfer";

const NUM_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ",", "0", "⌫"] as const;
const OP_KEYS = ["+", "−", "×", "÷"] as const; // − — минус из клавиатуры, маппится на '-'

interface Props {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  defaultType?: QuickType;
}

function useDebouncedSuggest(description: string, enabled: boolean, callback: (value: string) => void): void {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (timer.current) clearTimeout(timer.current);
    if (!enabled) return;
    timer.current = setTimeout(() => callback(description), 300);
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [description]);
}

export function QuickInputSheet({ open, onClose, onSaved, defaultType = "expense" }: Props): ReactNode {
  const [type, setType] = useState<QuickType>(defaultType);
  const [expr, setExpr] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [recentTxs, setRecentTxs] = useState<Pick<Transaction, "description" | "categoryId" | "deletedAt">[]>([]);
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [categoryAuto, setCategoryAuto] = useState(false);
  const [accountId, setAccountId] = useState("");
  const [accountToId, setAccountToId] = useState("");
  const [feeExpr, setFeeExpr] = useState("");
  const [rates, setRates] = useState<Array<{ fromCurrency: string; toCurrency: string; rate: number; source: "auto" | "manual" }>>([]);
  const [date, setDate] = useState(todayIso());
  const [description, setDescription] = useState("");
  const [selectedTagIds, setSelectedTagIds] = useState<string[]>([]);
  const [showDate, setShowDate] = useState(false);
  const [showComment, setShowComment] = useState(false);
  const [showTags, setShowTags] = useState(false);
  const [showAccounts, setShowAccounts] = useState(false);
  const [showFee, setShowFee] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // v2.1.0 (B14): ref-guard против двойного сохранения — живёт до первого await.
  const savingRef = useRef(false);
  // v1.6.1: Android Back закрывает шторку быстрого ввода до выхода из приложения.
  useBackClose(open, onClose);

  const preview = useMemo(() => {
    const r = evaluateExpression(expr);
    return r.ok && r.value != null ? r.value : null;
  }, [expr]);

  const feePreview = useMemo(() => {
    if (type !== "transfer" || !feeExpr) return null;
    const r = evaluateExpression(feeExpr);
    return r.ok && r.value != null ? r.value : null;
  }, [type, feeExpr]);

  /**
   * v1.5.1: превью курса для кросс-валютного перевода. Раньше сумма
   * зачисления считалась молча 1:1, если курса нет — теперь пользователь
   * видит расчёт ещё до сохранения и подтверждает 1:1 явно.
   */
  const transferRate = useMemo(() => {
    if (type !== "transfer") return null;
    const from = accounts.find((a) => a.id === accountId);
    const to = accounts.find((a) => a.id === accountToId);
    if (!from || !to || from.currency === to.currency) return null;
    return { from, to, rate: pickRate(rates, from.currency, to.currency) };
  }, [type, accounts, accountId, accountToId, rates]);

  // Загрузка данных + автоподстановка счёта (T1.3.2).
  useEffect(() => {
    if (!open) return;
    // v2.1.2 (P1 ревью v2.1.1): флаг cancelled — поздний ответ (медленная БД,
    // гонка с закрытием шторки или сменой defaultType) больше не применяет
    // setState после размонтирования эффекта.
    let cancelled = false;
    setError("");
    setType(defaultType);
    void (async () => {
      try {
        const [accs, cats, tagList, local] = await Promise.all([
          listAccounts(),
          listCategories({ type: defaultType === "transfer" ? "expense" : defaultType, activeOnly: true }),
          listTags(),
          loadLocalSettings(getDb()),
        ]);
        if (cancelled) return;
        setAccounts(accs);
        setTags(tagList);
        setCategoryId(null);
        setCategoryAuto(false);
        const lastUsed = local.lastUsedAccountByType?.[defaultType];
        const initial = (lastUsed && accs.find((a) => a.id === lastUsed)?.id) || accs[0]?.id || "";
        setAccountId(initial);
        setAccountToId(accs.find((a) => a.id !== initial)?.id ?? "");
        setExpr("");
        setFeeExpr("");
        setDate(todayIso());
        setDescription("");
        setSelectedTagIds([]);
        const txs = await listTransactions();
        if (cancelled) return;
        setRecentTxs(txs.slice(0, 500));
        // Курсы для превью кросс-валютного перевода (v1.5.1).
        // v2.1.2 (P1 ревью v2.1.1): listExchangeRates() отбрасывает tombstones —
        // удалённый ручной курс больше не участвует в превью/сохранении.
        setRates(await listExchangeRates());
        // Сетка категорий по частоте за последние 30 дней (T1.3.1).
        const since = new Date();
        since.setDate(since.getDate() - 30);
        const sinceIso = localIso(since); // v1.5.1: локальный день, не UTC
        const freq = new Map<string, number>();
        for (const t of txs) {
          if (t.deletedAt || t.date < sinceIso || !t.categoryId) continue;
          freq.set(t.categoryId, (freq.get(t.categoryId) ?? 0) + 1);
        }
        const sorted = [...cats].sort(
          (a, b) => (freq.get(b.id) ?? 0) - (freq.get(a.id) ?? 0) || a.name.localeCompare(b.name),
        );
        if (cancelled) return;
        setCategories(sorted);
        setCategoryId(sorted[0]?.id ?? null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Ошибка загрузки");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultType]);

  // Подсказка категории по словам комментария (T1.3.3).
  useDebouncedSuggest(description, open && type !== "transfer" && !categoryAuto, (value) => {
    if (!value.trim()) return;
    const suggestion = suggestCategory(value, recentTxs, categories.map((c) => ({ id: c.id, name: c.name })));
    if (suggestion) setCategoryId(suggestion.id);
  });

  if (!open) return null;

  const accById = new Map(accounts.map((a) => [a.id, a]));
  const fromAcc = accById.get(accountId);
  const toAcc = accById.get(accountToId);

  function pressKey(k: string): void {
    setError("");
    if (k === "⌫") {
      setExpr((p) => p.slice(0, -1));
      return;
    }
    setExpr((p) => p + k);
  }

  function pressOp(op: string): void {
    // − (типографский минус) → '-'
    setExpr((p) => p + (op === "−" ? "-" : op === "×" ? "*" : op === "÷" ? "/" : op));
  }

  function evaluateNow(): void {
    const r = evaluateExpression(expr);
    if (r.ok && r.value != null) {
      setExpr(String(r.value).replace(".", ","));
    } else {
      setError(r.error || "Ошибка выражения");
    }
  }

  async function save(): Promise<void> {
    // v2.1.0 (B14): guard до первого await — двойной тап «Сохранить» успевал
    // пройти до setSaving(true): до него стоят await getAll/confirmRequest
    // (курс валют), операция сохранялась дважды.
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      setError("");
      const calc = evaluateExpression(expr);
      if (!calc.ok || calc.value == null) {
        setError(calc.error || "Введите сумму");
        return;
      }
      let amountMinor: number;
      try {
        amountMinor = toMinor(String(calc.value));
      } catch {
        setError("Некорректная сумма");
        return;
      }
      if (amountMinor <= 0) {
        setError("Сумма должна быть положительной");
        return;
      }
      let feeMinor = 0;
      if (type === "transfer") {
        if (!accountId || !accountToId) {
          setError("Выберите счета перевода");
          return;
        }
        if (accountId === accountToId) {
          setError("Счета должны быть разными");
          return;
        }
        if (feeExpr) {
          const f = evaluateExpression(feeExpr);
          if (!f.ok || f.value == null) {
            setError(f.error || "Некорректная комиссия");
            return;
          }
          // v2.1.2 (P2): значение калькулятора комиссии может быть в научной
          // нотации (1e-7, 1e+21) — toMinor на такой строке бросает; показываем
          // понятную ошибку вместо необработанного исключения.
          try {
            feeMinor = toMinor(String(f.value));
          } catch {
            setError("Комиссия вне допустимого диапазона (научная нотация)");
            return;
          }
          if (feeMinor < 0) {
            setError("Комиссия не может быть отрицательной");
            return;
          }
        }
      } else if (!categoryId) {
        setError("Выберите категорию");
        return;
      }
      // Кросс-валютный перевод: сумма зачисления по курсу.
      let toAmountMinor: number | null = null;
      let currency = fromAcc?.currency ?? "RUB";
      if (type === "transfer" && fromAcc && toAcc && fromAcc.currency !== toAcc.currency) {
        // v2.1.2 (P1 ревью v2.1.1): listExchangeRates() отбрасывает tombstones —
        // удалённый ручной курс больше не выбирается pickRate при сохранении.
        const ratesNow = await listExchangeRates();
        const rate = pickRate(ratesNow, fromAcc.currency, toAcc.currency);
        if (rate === null) {
          // v1.5.1: явное согласие на 1:1 вместо молчаливой конвертации.
          const ok = await confirmRequest({
            title: "Курс не найден",
            message: `Курса ${fromAcc.currency} → ${toAcc.currency} нет в сохранённых. Зачислить 1:1 (по сумме списания)?`,
            confirmLabel: "Зачислить 1:1",
          });
          if (!ok) return;
        }
        toAmountMinor = Math.round(amountMinor * (rate ?? 1));
        currency = fromAcc.currency;
      }
      setSaving(true);
      await saveTransaction({
        type,
        amountMinor,
        currency,
        accountId,
        toAccountId: type === "transfer" ? accountToId : null,
        toAmountMinor: type === "transfer" ? toAmountMinor : null,
        feeMinor: type === "transfer" ? feeMinor : 0,
        categoryId: type === "transfer" ? null : categoryId,
        date,
        description: description.trim(),
        tagIds: selectedTagIds,
      });
      await saveLastUsedAccount(type, accountId); // T1.3.2
      onSaved();
      onClose();
      haptic();
      toast(`Сохранено: ${fmtMoney(amountMinor, currency)}`, "success");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось сохранить");
    } finally {
      setSaving(false);
      // v2.1.0 (B14): сброс guard в finally — форма готова к следующему вводу.
      savingRef.current = false;
    }
  }

  const pillCls = "rounded-full bg-surface-2 px-3 py-1.5 text-xs font-medium text-muted active:bg-surface-3 max-w-[45%] truncate";
  const calcBtnCls = "flex h-11 items-center justify-center rounded-lg bg-surface-2 text-lg font-semibold text-main active:bg-surface-3";
  const keyBtnCls = "flex h-11 items-center justify-center rounded-lg bg-surface-2 text-lg font-medium text-main active:bg-surface-3";

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50" onClick={onClose}>
      <div
        className="safe-bottom max-h-[96dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-main">Быстрый ввод</h2>
          <button onClick={onClose} className="text-faint active:text-muted">✕</button>
        </div>

        {/* Тип операции */}
        <div className="mb-3 flex gap-2">
          {(["expense", "income", "transfer"] as QuickType[]).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setType(t);
                setCategoryAuto(false);
                setError("");
                void (async () => {
                  const cats = await listCategories({ type: t === "transfer" ? "expense" : t, activeOnly: true });
                  setCategories(cats);
                  setCategoryId(t === "transfer" ? null : cats[0]?.id ?? null);
                })();
              }}
              className={`flex-1 rounded-lg py-2 text-sm font-medium ${
                type === t
                  ? t === "expense" ? "bg-red-500 text-white" : t === "income" ? "bg-emerald-600 text-white" : "bg-sky-600 text-white"
                  : "bg-surface-2 text-muted"
              }`}
            >
              {t === "expense" ? "Расход" : t === "income" ? "Доход" : "Перевод"}
            </button>
          ))}
        </div>

        {/* Сумма + превью вычисления */}
        <div className="mb-3 rounded-xl bg-surface-2 px-3 py-2 text-right">
          <p className="min-h-7 text-xl font-semibold text-main tabular-nums" style={{ fontVariantNumeric: "tabular-nums" }}>
            {expr || <span className="text-faint">0</span>}
            {fromAcc && type !== "transfer" ? ` ${fromAcc.currency}` : type === "transfer" && fromAcc ? ` ${fromAcc.currency}` : ""}
          </p>
          {preview != null && /[\-+*/]/.test(expr) && (
            <p className="text-xs text-muted">= {fmtMoney(Math.round(preview * 100), fromAcc?.currency ?? "RUB")}</p>
          )}
          {/* v1.5.1: превью зачисления для кросс-валютного перевода */}
          {transferRate && transferRate.rate != null && preview != null && (
            <p className="text-xs text-muted">
              Зачисление ≈ {fmtMoney(Math.round(preview * 100 * transferRate.rate), transferRate.to.currency)}
            </p>
          )}
          {/* v2.1.3 (W-6): ЯВНОЕ предупреждение об отсутствии курса — видно
              сразу после выбора кросс-валютной пары, ДО ввода суммы (раньше
              появлялось только после ввода, а до сохранения пользователь
              узнавал о проблеме лишь из confirm-диалога). Подсказка ведёт в
              «Валюты», как в диалоге перевода. */}
          {transferRate && transferRate.rate == null && (
            <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
              Курса {transferRate.from.currency} → {transferRate.to.currency} нет — зачисление 1:1 по сумме списания.
              Задайте курс в разделе «Валюты»
            </p>
          )}
        </div>

        {/* Клавиатура-калькулятор */}
        <div className="mb-3 grid grid-cols-4 gap-1.5">
          {NUM_KEYS.slice(0, 3).map((k) => (
            <button key={k} type="button" onClick={() => pressKey(k)} className={keyBtnCls}>{k}</button>
          ))}
          <button type="button" onClick={() => pressOp(OP_KEYS[0])} className={calcBtnCls}>{OP_KEYS[0]}</button>
          {NUM_KEYS.slice(3, 6).map((k) => (
            <button key={k} type="button" onClick={() => pressKey(k)} className={keyBtnCls}>{k}</button>
          ))}
          <button type="button" onClick={() => pressOp(OP_KEYS[1])} className={calcBtnCls}>{OP_KEYS[1]}</button>
          {NUM_KEYS.slice(6, 9).map((k) => (
            <button key={k} type="button" onClick={() => pressKey(k)} className={keyBtnCls}>{k}</button>
          ))}
          <button type="button" onClick={() => pressOp(OP_KEYS[2])} className={calcBtnCls}>{OP_KEYS[2]}</button>
          <button type="button" onClick={() => pressKey(",")} className={keyBtnCls}>{","}</button>
          <button type="button" onClick={() => pressKey("0")} className={keyBtnCls}>{"0"}</button>
          <button type="button" onClick={() => pressKey("⌫")} className={keyBtnCls}>{"⌫"}</button>
          <button type="button" onClick={() => pressOp(OP_KEYS[3])} className={calcBtnCls}>{OP_KEYS[3]}</button>
        </div>
        <div className="mb-3 grid grid-cols-2 gap-1.5">
          <button type="button" onClick={evaluateNow} className="rounded-lg bg-surface-2 py-2.5 text-sm font-semibold text-main active:bg-surface-3">
            = Вычислить
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving}
            className="rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:bg-surface-3"
          >
            ✓ Сохранить
          </button>
        </div>

        {/* Сетка категорий 4×N (для expense/income) */}
        {type !== "transfer" && (
          <div className="mb-3 grid grid-cols-4 gap-1.5">
            {categories.map((c) => {
              const Icon = categoryIcon(c.icon);
              const selected = categoryId === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setCategoryId(c.id);
                    setCategoryAuto(true); // ручной выбор — подсказка не перезапишет
                  }}
                  className={`flex flex-col items-center gap-1 rounded-xl px-1 py-2 transition ${
                    selected ? "bg-emerald-600/15 ring-1 ring-emerald-500" : "bg-surface-2 active:bg-surface-3"
                  }`}
                >
                  <span
                    className="flex h-8 w-8 items-center justify-center rounded-full"
                    style={{ backgroundColor: `${c.color}22`, color: c.color }}
                  >
                    {Icon ? <Icon size={16} /> : <span className="text-xs font-bold">{c.name.slice(0, 1)}</span>}
                  </span>
                  <span className="w-full truncate text-center text-[10px] text-main">{c.name}</span>
                </button>
              );
            })}
            {categories.length === 0 && <p className="col-span-4 py-4 text-center text-sm text-faint">Нет категорий</p>}
          </div>
        )}

        {/* Пилюли: [Счёт][Дата][Комментарий][Теги] */}
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <button type="button" className={pillCls} onClick={() => setShowAccounts((v) => !v)}>
            {type === "transfer" ? `${fromAcc?.name ?? "Счёт"} → ${toAcc?.name ?? "?"}` : `${fromAcc?.icon ?? ""} ${fromAcc?.name ?? "Счёт"}`}
          </button>
          <button type="button" className={pillCls} onClick={() => setShowDate((v) => !v)}>
            {date === todayIso() ? "Сегодня" : dayLabel(date)}
          </button>
          <button type="button" className={pillCls} onClick={() => setShowComment((v) => !v)}>
            {description ? `💬 ${description.slice(0, 12)}` : "Комментарий"}
          </button>
          <button type="button" className={pillCls} onClick={() => setShowTags((v) => !v)}>
            {selectedTagIds.length > 0 ? `#${tags.find((t) => t.id === selectedTagIds[0])?.name ?? ""}${selectedTagIds.length > 1 ? ` +${selectedTagIds.length - 1}` : ""}` : "Теги"}
          </button>
          {type === "transfer" && (
            <button type="button" className={pillCls} onClick={() => setShowFee((v) => !v)}>
              {feeExpr ? `Комиссия ${feeExpr}` : "Комиссия"}
            </button>
          )}
        </div>

        {showAccounts && (
          <div className="mb-2 space-y-2 rounded-xl bg-surface-2 p-2">
            <Select
              value={accountId}
              onChange={setAccountId}
              placeholder="Счёт списания"
              options={accounts.map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))}
            />
            {type === "transfer" && (
              <Select
                value={accountToId}
                onChange={setAccountToId}
                placeholder="Счёт зачисления"
                options={accounts.filter((a) => a.id !== accountId).map((a) => ({ value: a.id, label: `${a.icon} ${a.name}` }))}
              />
            )}
          </div>
        )}
        {showDate && (
          <div className="mb-2 rounded-xl bg-surface-2 p-2">
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={INPUT_CLS_SMALL} />
          </div>
        )}
        {showComment && (
          <div className="mb-2 rounded-xl bg-surface-2 p-2">
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Комментарий (по нему подсказывается категория)"
              maxLength={500}
              className={INPUT_CLS_SMALL}
            />
            {categoryAuto && categoryId && categories.some((c) => c.id === categoryId) && (
              <p className="mt-1 text-xs text-faint">Категория выбрана вручную</p>
            )}
          </div>
        )}
        {showTags && (
          <div className="mb-2 flex flex-wrap gap-1.5 rounded-xl bg-surface-2 p-2">
            {tags.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setSelectedTagIds((p) => (p.includes(t.id) ? p.filter((x) => x !== t.id) : [...p, t.id]))}
                className={`rounded-full px-2.5 py-1 text-xs font-medium ${
                  selectedTagIds.includes(t.id) ? "text-white" : "bg-surface text-muted"
                }`}
                style={selectedTagIds.includes(t.id) ? { backgroundColor: t.color } : undefined}
              >
                #{t.name}
              </button>
            ))}
            {tags.length === 0 && <span className="text-xs text-faint">Теги ещё не созданы</span>}
          </div>
        )}
        {showFee && type === "transfer" && (
          <div className="mb-2 rounded-xl bg-surface-2 p-2">
            <input
              type="text"
              inputMode="decimal"
              value={feeExpr}
              onChange={(e) => setFeeExpr(e.target.value)}
              placeholder="Комиссия в валюте счёта списания"
              className={INPUT_CLS_SMALL}
            />
            {feePreview != null && <p className="mt-1 text-xs text-muted">= {feePreview}</p>}
          </div>
        )}

        {error && <p className="mb-2 text-sm font-medium text-red-600">{error}</p>}
      </div>
    </div>
  );
}

const INPUT_CLS_SMALL =
  "w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none";

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
