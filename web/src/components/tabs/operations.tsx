"use client";

/**
 * Вкладка «Операции» (v1.5): группировка по датам с итогами, свайпы
 * (влево — удаление + Undo 5 сек, вправо — дублирование на сегодня),
 * чипсы-фильтры (период, тип, счёт, категория, тег), кириллический поиск
 * с дебаунсом 150 мс (T1.6.4), сводка строго по отфильтрованному набору,
 * виртуализация при > 300 записей (@tanstack/react-virtual, T1.6.5),
 * комиссии переводов отображаются в строках переводов.
 */
import { ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useTabDataReload } from "./use-tab-reload";
import { Select } from "@/components/ui";
import { useBackClose } from "@/domain/back-close";
import { SwipeRow } from "@/components/swipe-row";
import { QuickInputSheet } from "@/components/quick-input";
import { AccountDialog, TransactionDialog, applyTemplate } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Account, Category, EnrichedTx, Member, Tag, Template } from "@/types-ui";
import { buildCsv } from "@/domain/csv";
import { saveOrDownload } from "@/domain/bridge";
import { filterTxByScope } from "@/domain/sync/scope";
import { ScopeFilter } from "@/db/schema";
import { fmtMoney, haptic } from "@/domain/preferences";
import { dayLabel, localIso, todayIso } from "@/domain/format";
import { analyticsTotals, dayGroups } from "@/domain/analytics";
import { debounceSearch } from "@/domain/search";
import {
  balancesForAccounts,
  deleteTransaction,
  duplicateTransactionToday,
  listAccounts,
  listCategories,
  listExchangeRates,
  listMembers,
  listTags,
  listTemplates,
  listTransactions,
  restoreTransaction,
} from "@/db/repo";

type Period = "day" | "week" | "month" | "all" | "custom";

const PERIOD_LABELS: Record<Period, string> = {
  day: "День",
  week: "Неделя",
  month: "Месяц",
  all: "Все",
  custom: "Свой",
};

const UNDO_TOAST_MS = 5000; // T1.6.3: окно отмены 5 секунд

function periodRange(period: Period, customFrom: string, customTo: string): { from: string; to: string } {
  const iso = localIso; // v1.6.0: локальный календарный день (UTC-срез во Владивостоке до 10:00 давал «вчера»)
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

// v2.1.3 (W-2): заголовок дня несёт флаги конвертации итогов (mixed —
// «смешанные валюты», skipped — сколько операций дня без курса).
type Row =
  | { kind: "header"; date: string; income: number; expense: number; mixed: boolean; skipped: number }
  | { kind: "tx"; tx: EnrichedTx };

export interface OperationsPreset {
  dateFrom?: string;
  dateTo?: string;
  type?: "income" | "expense" | "transfer";
  categoryId?: string;
  /** Drill-down «По тегам» (v1.8.1, T3.3.5). */
  tagId?: string;
  /** Долги/возвраты (операции с debtId !== null) — из «Аналитики» (T3.3). */
  debtOnly?: boolean;
  nonce: number;
}

export function OperationsTab({
  preset,
  hideAmounts = false,
  active = true,
}: {
  /** Drill-down из «Аналитики» (T3.3.2): предвыставленные фильтры. */
  preset?: OperationsPreset | null;
  /** Маскировка сумм выполняется глобально в fmtMoney (preferences.ts). */
  hideAmounts?: boolean;
  /** v2.0.0 (B0.2): keep-alive вкладки — true только когда вкладка видима. */
  active?: boolean;
} = {}): ReactNode {
  const [transactions, setTransactions] = useState<EnrichedTx[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [accountFilter, setAccountFilter] = useState<string>("all");
  const [period, setPeriod] = useState<Period>("month");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [tagFilter, setTagFilter] = useState("");
  // v1.8.1 (P1.7): «Только долги» — локальное состояние со снимаемым чипом
  // (раньше читалось только из preset и не сбрасывалось кнопкой фильтров).
  const [debtOnly, setDebtOnly] = useState(false);
  // Этап 2 (T2.4): единый ScopeFilter + фильтр автора операций.
  const [members, setMembers] = useState<Member[]>([]);
  const [currentMemberId, setCurrentMemberId] = useState("");
  const [scope, setScope] = useState<ScopeFilter | "">("");
  const [authorFilter, setAuthorFilter] = useState<"all" | string>("all");
  const [quickOpen, setQuickOpen] = useState(false);
  const [txOpen, setTxOpen] = useState(false);
  const [txEditing, setTxEditing] = useState<EnrichedTx | null>(null);
  const [templateSheetOpen, setTemplateSheetOpen] = useState(false);
  // v1.6.1: Android Back закрывает открытую шторку до выхода из приложения.
  useBackClose(templateSheetOpen, () => setTemplateSheetOpen(false));
  const [templates, setTemplates] = useState<Array<Template & { categoryName: string }>>([]);
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  // v2.1.2 (P1 ревью v2.1.1): курсы для сводки (единые инварианты со «Статистикой»).
  const [rates, setRates] = useState<Awaited<ReturnType<typeof listExchangeRates>>>([]);
  // v2.1.0 (C21): ref на обёртку ленты (скролл-контейнер — <main>, см. ниже).
  const listRef = useRef<HTMLDivElement | null>(null);
  // v2.1.1: корень вкладки — наблюдается ResizeObserver'ом (см. эффект ниже).
  const rootRef = useRef<HTMLDivElement | null>(null);
  const debouncer = useRef(debounceSearch((q: string) => setSearch(q), 150));

  const range = useMemo(() => periodRange(period, customFrom, customTo), [period, customFrom, customTo]);

  const load = useCallback(async () => {
    const rangeNow = periodRange(period, customFrom, customTo);
    const txs = await listTransactions({
      type: (typeFilter || undefined) as EnrichedTx["type"] | undefined,
      categoryId: categoryFilter || undefined,
      tagId: tagFilter || undefined,
      accountId: accountFilter === "all" ? undefined : accountFilter,
      dateFrom: rangeNow.from || undefined,
      dateTo: rangeNow.to || undefined,
      search: search.trim() || undefined,
    });
    setTransactions(txs);
    const [cats, accs, tagList, fs, ms, local, rateList] = await Promise.all([
      listCategories({ activeOnly: true }),
      listAccounts(),
      listTags(),
      import("@/db/db").then((m) => m.loadFamilySettings(getDb())),
      listMembers(),
      import("@/db/db").then((m) => m.loadLocalSettings(getDb())),
      listExchangeRates(),
    ]);
    setCategories(cats);
    setAccounts(accs);
    setTags(tagList);
    setMembers(ms);
    setCurrentMemberId(local.currentMemberId);
    setBaseCurrency(fs.baseCurrency || "RUB");
    setRates(rateList); // v2.1.2 (P1): курсы для сводки вкладки
    setScope((prev) => prev || (fs.defaultScopeFilter as ScopeFilter) || "shared_and_mine");
    setBalances(await balancesForAccounts(accs));
  }, [period, customFrom, customTo, typeFilter, categoryFilter, tagFilter, accountFilter, search]);

  useEffect(() => {
    load().catch((e) => toast(e instanceof Error ? e.message : "Ошибка загрузки", "error"));
  }, [load]);

  // Событие от быстрого ввода (FAB сохраняет операцию с любой вкладки).
  // v2.0.0 (B0.2): скрытая вкладка не перезагружается — dirtyRef до показа.
  useTabDataReload(active, load);

  // Drill-down (T3.3.2): предвыставленные фильтры периода/типа/категории.
  const presetNonce = preset?.nonce;
  useEffect(() => {
    if (!preset) return;
    if (preset.dateFrom || preset.dateTo) {
      setPeriod("custom");
      setCustomFrom(preset.dateFrom ?? "");
      setCustomTo(preset.dateTo ?? "");
    }
    // v1.8.1 (P1.7): незаданные в preset фильтры СБРАСЫВАЮТСЯ — старые
    // type/category/tag от предыдущего drill-down не «залипают».
    setTypeFilter(preset.type ?? "");
    setCategoryFilter(preset.categoryId ?? "");
    setTagFilter(preset.tagId ?? "");
    setDebtOnly(preset.debtOnly ?? false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presetNonce]);

  // Дебаунс поиска 150 мс (T1.6.4).
  function onSearchChange(value: string): void {
    setSearchInput(value);
    debouncer.current.push(value);
  }

  // v1.8.1 (P1.7): есть ли активные фильтры (для кнопки «Сбросить фильтры»).
  const hasActiveFilters =
    debtOnly ||
    typeFilter !== "" ||
    categoryFilter !== "" ||
    tagFilter !== "" ||
    accountFilter !== "all" ||
    authorFilter !== "all" ||
    searchInput !== "";

  // v1.8.1 (P1.7): сброс всех фильтров (включая «Только долги») к дефолту.
  function resetFilters(): void {
    setDebtOnly(false);
    setTypeFilter("");
    setCategoryFilter("");
    setTagFilter("");
    setAccountFilter("all");
    setAuthorFilter("all");
    setSearchInput("");
    debouncer.current.push("");
    setPeriod("month");
    setCustomFrom("");
    setCustomTo("");
  }

  // Этап 2 (T2.4): видимые операции = scope-фильтр счетов + фильтр автора.
  const visibleTxs = useMemo(() => {
    let out = transactions;
    if (scope !== "" && scope !== "all_family") out = filterTxByScope(out, accounts, currentMemberId, scope);
    if (authorFilter !== "all") out = out.filter((t) => t.authorId === authorFilter);
    if (debtOnly) out = out.filter((t) => t.debtId != null); // v1.8.1: локальное состояние
    return out;
  }, [transactions, accounts, currentMemberId, scope, authorFilter, debtOnly]);

  // Сводка СТРОГО по отфильтрованному набору (T1.6.2).
  // v2.1.2 (P1 ревью v2.1.1): единые инварианты со «Статистикой» (analyticsTotals):
  // конвертация в базовую валюту по курсам, исключение долгов (debtId != null),
  // комиссии без двойного учёта. Раньше totalsByType складывал суммы в СВОИХ
  // валютах операций — сводка была верной только для одноязычных расходов.
  const summary = useMemo(() => {
    const t = analyticsTotals(visibleTxs, baseCurrency, rates);
    return { income: t.income, expense: t.expense, fees: t.fees, balance: t.income - t.expenseTotal, skipped: t.skippedWithoutRate };
  }, [visibleTxs, baseCurrency, rates]);

  // Лента: группировка по датам.
  // v2.1.3 (W-2): итоги дня — в ТЕКУЩЕЙ базовой валюте через dayGroups
  // (txAmountInBase → pickRate, единые инварианты со сводкой периода и
  // «Статистикой»): раньше заголовок дня складывал amountMinor в СВОИХ
  // валютах операций (10 USD + 500 RUB = 510 «безымянных единиц»). Без курса
  // операция пропускается из итога с подсчётом; mixed — в дне несколько валют.
  const groups = useMemo(() => dayGroups(visibleTxs, baseCurrency, rates), [visibleTxs, baseCurrency, rates]);

  // Плоский список строк для виртуализации (> 300 записей, T1.6.5).
  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const g of groups) {
      out.push({
        kind: "header",
        date: g.date,
        income: g.income,
        expense: g.expense,
        mixed: g.mixedCurrencies,
        skipped: g.skippedWithoutRate,
      });
      for (const tx of g.items) out.push({ kind: "tx", tx });
    }
    return out;
  }, [groups]);

  // v2.0.0 (B0.2, живой тест v1.8.1): первичный вывод ленты ограничен —
  // свыше 100 строк включается виртуализатор (без него тап по вкладке
  // монтировал сотни DOM-узлов и фризил WebView на бюджетных телефонах).
  const VIRTUAL_THRESHOLD = 100;
  // v2.1.0 (C21): скролл-контейнер ленты — СТРАНИЦА (<main>), а не вложенный
  // div: раньше было два вложенных скролла (внутренний max-h + внешний main).
  // scrollMargin — смещение ленты от начала <main>, измеряется после монтирования.
  const [scrollParent] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? (document.querySelector("main") as HTMLElement | null) : null,
  );
  const [scrollMargin, setScrollMargin] = useState(0);
  const useVirtual = rows.length > VIRTUAL_THRESHOLD && scrollParent !== null;
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollParent,
    estimateSize: (i) => (rows[i].kind === "header" ? 30 : 66),
    overscan: 12,
    enabled: useVirtual,
    scrollMargin,
  });

  useEffect(() => {
    if (!useVirtual || !listRef.current || !scrollParent) return;
    const measure = () => {
      const wrap = listRef.current;
      if (!wrap) return;
      // v2.1.1: скрытая вкладка (keep-alive display:none) даёт нулевые
      // прямоугольники — измерение бессмысленно и портит scrollMargin.
      if (!active) return;
      // Смещение ленты относительно скролл-контейнера в потоке документа
      // (константа при скролле — оба прямоугольника сдвигаются вместе).
      const margin = wrap.getBoundingClientRect().top - scrollParent.getBoundingClientRect().top + scrollParent.scrollTop;
      setScrollMargin((prev) => (Math.abs(prev - margin) > 1 ? Math.round(margin) : prev));
    };
    // v2.1.1: повторное измерение батчится в кадр анимации — ResizeObserver
    // может сработать несколько раз за один layout-проход.
    let frame: number | null = null;
    const schedule = () => {
      if (typeof requestAnimationFrame === "undefined") {
        measure();
        return;
      }
      if (frame !== null) return; // измерение уже запланировано в текущий кадр
      frame = requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    // v2.1.1: активация вкладки (active: false → true) и изменение высоты
    // контента НАД лентой (раскрытие фильтров, сводка, чипы) раньше не
    // пересчитывали scrollMargin: window resize не ловит ни то, ни другое —
    // виртуализация начинала рисовать строки со смещением «прыжка».
    // ResizeObserver на корне вкладки ловит оба случая (высота корня меняется,
    // а при display:none→block срабатывает 0 → высота).
    measure();
    if (typeof ResizeObserver !== "undefined" && rootRef.current) {
      const ro = new ResizeObserver(schedule);
      ro.observe(rootRef.current);
      window.addEventListener("resize", schedule);
      return () => {
        window.removeEventListener("resize", schedule);
        ro.disconnect();
        if (frame !== null && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(frame);
      };
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [useVirtual, scrollParent, rows.length, active]);

  async function exportCsv(): Promise<void> {
    const csv = buildCsv(visibleTxs);
    const filename = `operations_${todayIso()}.csv`;
    const mode = saveOrDownload(filename, csv, "text/csv");
    if (mode === "bridge") toast("Файл сохранён в Downloads", "success");
  }

  function swipeDelete(tx: EnrichedTx): void {
    void (async () => {
      // v2.1.0 (C21): ошибка удаления не остаётся необработанным rejection.
      try {
        await deleteTransaction(tx.id);
      } catch (e) {
        toast(e instanceof Error ? e.message : "Не удалось удалить операцию", "error", 5000);
        return;
      }
      haptic();
      await load();
      // T1.6.3: тост с «Отменить» — 1 тап полностью восстанавливает запись.
      toast("Операция удалена", "info", UNDO_TOAST_MS, () => {
        void (async () => {
          await restoreTransaction(tx.id);
          await load();
          toast("Восстановлено", "success");
        })();
      });
    })();
  }

  function swipeDuplicate(tx: EnrichedTx): void {
    void (async () => {
      // v2.1.0 (C21): try/catch — ошибка копирования не остаётся без тоста.
      try {
        await duplicateTransactionToday(tx.id);
      } catch (e) {
        toast(e instanceof Error ? e.message : "Не удалось скопировать операцию", "error", 5000);
        return;
      }
      haptic();
      await load();
      toast("Скопировано на сегодня", "success");
    })();
  }

  // v2.1.3 (W-2): правая часть заголовка дня — итоги в базовой валюте + пометки.
  // mixed: в дне несколько валют — пользователь должен видеть, что итог
  // конвертирован; skipped: N операций дня без курса (в итог не вошли).
  function renderDayTotals(income: number, expense: number, mixed: boolean, skipped: number): ReactNode {
    return (
      <p className="text-xs text-faint tabular-nums">
        {income > 0 && <span className="text-emerald-600">+{fmtMoney(income, baseCurrency)}</span>}
        {income > 0 && expense > 0 && " · "}
        {expense > 0 && <span className="text-red-500">−{fmtMoney(expense, baseCurrency)}</span>}
        {mixed && <span className="ml-1 font-medium text-amber-600 dark:text-amber-400">· смешанные валюты</span>}
        {skipped > 0 && <span className="ml-1">· {skipped} без курса</span>}
      </p>
    );
  }

  function renderTx(t: EnrichedTx): ReactNode {
    return (
      <div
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
            {members.length > 1 && membersMap.get(t.authorId) && (
              <span
                className="mr-1 inline-flex h-4 w-4 translate-y-[2px] items-center justify-center rounded-full text-[9px] font-bold text-white"
                style={{ backgroundColor: membersMap.get(t.authorId)!.color }}
                title={membersMap.get(t.authorId)!.name}
              >
                {membersMap.get(t.authorId)!.avatarInitial}
              </span>
            )}
            {t.date}
            {t.description ? ` · ${t.description}` : ""}
            {t.tagNames.length > 0 ? ` · ${t.tagNames.map((n) => `#${n}`).join(" ")}` : ""}
          </p>
          {t.type === "transfer" && t.feeMinor > 0 && (
            <p className="text-xs text-amber-600 dark:text-amber-400">комиссия {fmtMoney(t.feeMinor, t.currency)}</p>
          )}
        </div>
        <div className="text-right">
          <p
            className={`text-sm font-semibold tabular-nums ${
              t.type === "income" ? "text-emerald-600" : t.type === "expense" ? "text-red-500" : "text-sky-600"
            }`}
            style={{ fontVariantNumeric: "tabular-nums" }}
          >
            {t.type === "income" ? "+" : t.type === "expense" ? "−" : ""}
            {fmtMoney(t.amountMinor, t.currency)}
          </p>
          <button
            onClick={(e) => {
              e.stopPropagation();
              swipeDelete(t);
            }}
            className="mt-1 p-1 text-xs text-faint active:text-red-500"
          >
            🗑
          </button>
        </div>
      </div>
    );
  }

  const chipBase = "shrink-0 rounded-full px-3 py-1.5 text-xs font-medium whitespace-nowrap transition";
  const chipOff = `${chipBase} bg-surface-2 text-muted active:bg-surface-3`;
  const chipOn = `${chipBase} bg-emerald-600 text-white`;

  const membersMap = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);

  const SCOPE_LABELS: Array<{ value: ScopeFilter; label: string }> = [
    { value: "shared_and_mine", label: "Общие и мои" },
    { value: "shared_only", label: "Только общие" },
    { value: "all_family", label: "Вся семья" },
    { value: "mine_only", label: "Только мои" },
  ];

  return (
    // v2.1.1: ref на корне вкладки — ResizeObserver отслеживает изменение
    // высоты контента над лентой (раскрытие фильтров) и активацию вкладки.
    <div ref={rootRef} className="mx-auto max-w-md px-4 py-4">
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
              {a.name} · {fmtMoney(balances.get(a.id) ?? 0, a.currency)}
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

      {/* ScopeFilter (T2.4): единый фильтр видимости счетов */}
      <div className="no-scrollbar mb-2 flex gap-2 overflow-x-auto pb-1">
        {SCOPE_LABELS.map((s) => (
          <button key={s.value} onClick={() => setScope(s.value)} className={scope === s.value ? chipOn : chipOff}>
            {s.label}
          </button>
        ))}
      </div>

      {/* Фильтр автора (T2.4 п.4): кто платил, в том числе с общего счёта */}
      {members.length > 1 && (
        <div className="no-scrollbar mb-3 flex gap-2 overflow-x-auto pb-1">
          <button onClick={() => setAuthorFilter("all")} className={authorFilter === "all" ? chipOn : chipOff}>
            Все авторы
          </button>
          {members.map((m) => (
            <button
              key={m.id}
              onClick={() => setAuthorFilter(m.id)}
              className={`flex items-center gap-1.5 ${authorFilter === m.id ? chipOn : chipOff}`}
            >
              <span
                className="flex h-4 w-4 items-center justify-center rounded-full text-[9px] font-bold text-white"
                style={{ backgroundColor: m.color }}
              >
                {m.avatarInitial}
              </span>
              {m.name}
            </button>
          ))}
        </div>
      )}

      {/* Сводка периода — строго по отфильтрованному набору */}
      <div className="mb-4 rounded-xl bg-surface p-3 shadow-sm">
        <div className="grid grid-cols-4 gap-2">
          <div>
            <p className="text-xs text-muted">Доходы</p>
            <p className="text-sm font-semibold text-emerald-600 tabular-nums">{fmtMoney(summary.income, baseCurrency)}</p>
          </div>
          <div>
            <p className="text-xs text-muted">Расходы</p>
            <p className="text-sm font-semibold text-red-500 tabular-nums">{fmtMoney(summary.expense, baseCurrency)}</p>
          </div>
          <div>
            <p className="text-xs text-muted">Комиссии</p>
            <p className="text-sm font-semibold text-amber-600 tabular-nums">{fmtMoney(summary.fees, baseCurrency)}</p>
          </div>
          <div>
            <p className="text-xs text-muted">Баланс</p>
            <p className={`text-sm font-semibold tabular-nums ${summary.balance >= 0 ? "text-main" : "text-red-600"}`}>
              {fmtMoney(summary.balance, baseCurrency)}
            </p>
          </div>
        </div>
        {/* v2.1.2 (P1): операции без курса в базовую валюту честно исключены из сводки */}
        {summary.skipped > 0 && <p className="mt-2 text-xs text-faint">({summary.skipped} без курса)</p>}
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

      {/* Фильтры: поиск (дебаунс 150 мс), тип, категория, тег */}
      <div className="mb-3 space-y-2 rounded-xl bg-surface p-3 shadow-sm">
        <input
          type="search"
          placeholder="Поиск: описание, категория, тег, счёт, сумма…"
          value={searchInput}
          onChange={(e) => onSearchChange(e.target.value)}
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
              { value: "transfer", label: "Переводы" },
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
        {tags.length > 0 && (
          <Select
            value={tagFilter}
            onChange={setTagFilter}
            options={[{ value: "", label: "Все теги" }, ...tags.map((t) => ({ value: t.id, label: `#${t.name}` }))]}
          />
        )}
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
        {/* v1.8.1 (P1.7): снимаемый чип «Только долги» (drill-down «Долги/возвраты») */}
        {debtOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setDebtOnly(false)}
              className="rounded-full bg-sky-100 px-3 py-1.5 text-xs font-medium text-sky-700 active:bg-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:active:bg-sky-900"
            >
              Только долги ✕
            </button>
          </div>
        )}
        {/* v1.8.1 (P1.7): сброс всех фильтров одной кнопкой (включая «Только долги») */}
        {hasActiveFilters && (
          <button
            onClick={resetFilters}
            className="w-full rounded-lg bg-surface-2 py-2 text-xs font-medium text-muted active:bg-surface-3"
          >
            Сбросить фильтры
          </button>
        )}
      </div>

      {/* Действия */}
      <div className="mb-3 grid grid-cols-3 gap-2">
        <button
          onClick={() => setQuickOpen(true)}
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
              // v2.1.3 (W-1): храним полный Template (вместе с toAccountId) —
              // раньше при применении шаблона перевода из шторки терялся счёт
              // зачисления (toAccountId: null в inline-saveTransaction).
              templatesFull.map((t) => ({
                ...t,
                categoryName: t.categoryId ? catName.get(t.categoryId) ?? "" : "",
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

      {/* Лента: виртуализация при > 300 строк. v2.1.0 (C21): скролл единый
          (<main>), высоты строк измеряются (measureElement + data-index). */}
      {useVirtual ? (
        <div ref={listRef}>
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((vRow) => {
              const row = rows[vRow.index];
              return (
                <div
                  key={row.kind === "header" ? `h-${row.date}` : row.tx.id}
                  data-index={vRow.index}
                  ref={virtualizer.measureElement}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${vRow.start - scrollMargin}px)`,
                  }}
                >
                  {row.kind === "header" ? (
                    <div className="flex items-center justify-between bg-bg px-1 py-1.5">
                      <p className="text-xs font-semibold text-muted">{dayLabel(row.date)}</p>
                      {renderDayTotals(row.income, row.expense, row.mixed, row.skipped)}
                    </div>
                  ) : (
                    <div className="pb-2">
                      <SwipeRow
                        onSwipeLeft={() => swipeDelete(row.tx)}
                        onSwipeRight={() => swipeDuplicate(row.tx)}
                      >
                        {renderTx(row.tx)}
                      </SwipeRow>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {groups.length === 0 && <p className="py-8 text-center text-sm text-faint">Операций не найдено</p>}
          {groups.map((g) => (
            <div key={g.date}>
              <div className="mb-1.5 flex items-center justify-between px-1">
                <p className="text-xs font-semibold text-muted">{dayLabel(g.date)}</p>
                {renderDayTotals(g.income, g.expense, g.mixedCurrencies, g.skippedWithoutRate)}
              </div>
              <div className="space-y-2">
                {g.items.map((t) => (
                  <SwipeRow
                    key={t.id}
                    onSwipeLeft={() => swipeDelete(t)}
                    onSwipeRight={() => swipeDuplicate(t)}
                  >
                    {renderTx(t)}
                  </SwipeRow>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Шаблоны: быстрая операция */}
      {templateSheetOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50" onClick={() => setTemplateSheetOpen(false)}>
          <div
            className="safe-bottom max-h-[92dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-4"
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
                        // v2.1.3 (W-1): единый путь через applyTemplate (dialogs.tsx)
                        // вместо inline-копии с багами: счёт берётся из шаблона или
                        // фильтра счетов (без него — ЯВНАЯ ошибка, не битая запись с
                        // пустым accountId); переводы сохраняют toAccountId;
                        // кросс-валютные конвертируются по курсу, а при отсутствии
                        // курса — ЯВНАЯ ошибка, не молчаливая 1:1. try/catch + toast —
                        // сбой больше не остаётся необработанным rejection.
                        try {
                          await applyTemplate(t, accountFilter !== "all" ? accountFilter : null);
                          haptic();
                          setTemplateSheetOpen(false);
                          await load();
                          toast("Операция создана по шаблону", "success");
                        } catch (e) {
                          toast(e instanceof Error ? e.message : "Не удалось применить шаблон", "error", 5000);
                        }
                      })()
                    }
                    className="flex w-full items-center justify-between rounded-lg bg-surface-2 px-3 py-3 text-left active:bg-surface-3"
                  >
                    <div>
                      <p className="text-sm font-medium text-main">{t.categoryName || "—"}</p>
                      <p className="text-xs text-muted">{t.description || ""}</p>
                    </div>
                    <p className="text-sm font-semibold text-main">{fmtMoney(t.amountMinor, t.currency)}</p>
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

      <QuickInputSheet open={quickOpen} onClose={() => setQuickOpen(false)} onSaved={load} />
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
                toAmountMinor: txEditing.toAmountMinor,
                feeMinor: txEditing.feeMinor,
                categoryId: txEditing.categoryId,
                date: txEditing.date,
                description: txEditing.description,
                tagIds: txEditing.tagIds,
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

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}
