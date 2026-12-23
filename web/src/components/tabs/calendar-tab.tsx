"use client";

/**
 * Финансовый календарь (T3.2): сетка месяца Пн–Вс с быстрым переключением
 * месяцев; маркеры «+доход» / «−расход», пунктирные прогнозные маркеры
 * будущих RecurringRule (чистая логика domain/calendar.ts), нейтральная
 * отметка «0 трат». Тап по дню открывает bottom sheet (useBackClose) со
 * списком фактических и прогнозных операций + кнопка «Добавить в этот день»
 * (TransactionDialog с этой датой).
 */
import { ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { TransactionDialog } from "@/components/dialogs";
import { useBackClose } from "@/domain/back-close";
import { EnrichedTx, Account } from "@/types-ui";
import { fmtMoney } from "@/domain/preferences";
import { monthLabel, localTodayIso } from "@/domain/format";
import { buildMonthGrid, dayFacts, type CalendarDayCell } from "@/domain/calendar";
import { toRateLike } from "@/domain/rates";
import { listAccounts, listAllTransactionIds, listExchangeRates, listRecurringRules, listTransactions } from "@/db/repo";
import { useTabDataReload } from "./use-tab-reload";
import { loadFamilySettings } from "@/db/db";
import { RecurringRule } from "@/db/schema";

const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

function monthKeyShift(monthKey: string, delta: number): string {
  const y = Number(monthKey.slice(0, 4));
  const m = Number(monthKey.slice(5, 7)) - 1 + delta;
  const ny = y + Math.floor(m / 12);
  const nm = ((m % 12) + 12) % 12;
  return `${ny}-${String(nm + 1).padStart(2, "0")}`;
}

export function CalendarTab({ active = true }: { active?: boolean }): ReactNode {
  // v2.1.2 (P1 ревью v2.1.1): стартовый месяц — по ЛОКАЛЬНОЙ дате устройства.
  // toISOString() даёт UTC: во Владивостоке (UTC+10) при системном времени
  // 2026-02-28T14:30Z (= 2026-03-01 00:30 local) календарь открывался на
  // «2026-02» вместо «2026-03» (тот же класс бага, что в v1.5.1 P1).
  const [monthKey, setMonthKey] = useState(() => localTodayIso().slice(0, 7));
  const [loading, setLoading] = useState(true);
  const [txs, setTxs] = useState<EnrichedTx[]>([]);
  const [rules, setRules] = useState<RecurringRule[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [rates, setRates] = useState<Awaited<ReturnType<typeof listExchangeRates>>>([]);
  const [txIds, setTxIds] = useState<Set<string>>(new Set());
  const [selectedDay, setSelectedDay] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const load = useCallback(async () => {
    const db = getDb();
    const [fs, txList, allTxIds, ruleList, accs, rateList] = await Promise.all([
      loadFamilySettings(db),
      listTransactions({}),
      listAllTransactionIds(), // v1.8.1 (P1.4): включая tombstones
      listRecurringRules(true),
      listAccounts(),
      listExchangeRates(),
    ]);
    setBaseCurrency(fs.baseCurrency || "RUB");
    setTxs(txList);
    setRules(ruleList);
    setAccounts(accs);
    setRates(rateList);
    setTxIds(allTxIds); // полный набор id — удалённый автоплатёж не «воскресает» в прогнозе
    setLoading(false);
  }, []);

  useEffect(() => {
    load().catch(() => setLoading(false));
  }, [load]);

  // v2.0.0 (B0.2): скрытая вкладка не перезагружается — dirtyRef до показа.
  useTabDataReload(active, load);

  const today = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }, []);

  const cells = useMemo(
    () => buildMonthGrid(monthKey, today, txs, rules, baseCurrency, rates.map(toRateLike), txIds),
    [monthKey, today, txs, rules, baseCurrency, rates, txIds],
  );

  useBackClose(selectedDay !== null, () => setSelectedDay(null));
  // v1.8.1 (P1.6): дубль useBackClose для addOpen УБРАН — TransactionDialog
  // (dialogs.tsx) уже регистрирует свою запись «Назад» при open; второй
  // хук давал двойной pop и преждевременно закрывал шторку дня.

  const dayTxs = useMemo(() => (selectedDay ? dayFacts(txs, selectedDay) : []), [txs, selectedDay]);
  const dayForecast = useMemo(() => (selectedDay ? cells.find((c) => c.date === selectedDay)?.forecast ?? [] : []), [cells, selectedDay]);

  if (loading) {
    return <p className="py-10 text-center text-sm text-faint">Загрузка…</p>;
  }

  return (
    <div>
      {/* Переключение месяцев (T3.2.1) */}
      <div className="mb-3 flex items-center gap-2">
        <button
          onClick={() => setMonthKey(monthKeyShift(monthKey, -1))}
          className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-main active:bg-surface-3"
          aria-label="Предыдущий месяц"
        >
          ←
        </button>
        <div className="flex-1 text-center">
          <input
            type="month"
            value={monthKey}
            onChange={(e) => e.target.value && setMonthKey(e.target.value)}
            className="w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-center text-main focus:border-emerald-500 focus:outline-none"
          />
        </div>
        <button
          onClick={() => setMonthKey(monthKeyShift(monthKey, 1))}
          className="rounded-lg bg-surface-2 px-3 py-2 text-sm text-main active:bg-surface-3"
          aria-label="Следующий месяц"
        >
          →
        </button>
      </div>

      {/* Сетка Пн–Вс (T3.2.1) */}
      <div className="rounded-xl bg-surface p-3 shadow-sm">
        <div className="mb-1 grid grid-cols-7 gap-1">
          {WEEKDAYS.map((w) => (
            <p key={w} className="text-center text-[10px] font-medium text-muted">
              {w}
            </p>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {cells.map((c: CalendarDayCell) => {
            const isToday = c.date === today;
            return (
              <button
                key={c.date}
                onClick={() => setSelectedDay(c.date)}
                className={`flex min-h-[44px] flex-col items-center rounded-lg p-1 transition active:bg-surface-2 ${
                  c.inMonth ? "" : "opacity-35"
                } ${selectedDay === c.date ? "bg-surface-2" : ""}`}
              >
                <span
                  className={`text-xs tabular-nums ${isToday ? "font-bold text-emerald-600" : "text-main"} ${
                    c.income > 0 || c.expense > 0 ? "font-semibold" : ""
                  }`}
                >
                  {Number(c.date.slice(8, 10))}
                </span>
                <span className="mt-0.5 flex flex-wrap items-center justify-center gap-0.5">
                  {c.income > 0 && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" title={`Доход ${fmtMoney(c.income, baseCurrency)}`} />}
                  {c.expense > 0 && <span className="h-1.5 w-1.5 rounded-full bg-red-500" title={`Расход ${fmtMoney(c.expense, baseCurrency)}`} />}
                  {c.forecast.map((f) => (
                    <span
                      key={`${f.ruleId}:${f.date}`}
                      className="h-1.5 w-1.5 rounded-full border border-dashed border-sky-500"
                      title={`Прогноз: ${f.description}`}
                    />
                  ))}
                  {c.zeroSpend && <span className="h-1.5 w-1.5 rounded-full bg-surface-3" title="0 трат" />}
                </span>
              </button>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-center gap-3 text-[10px] text-muted">
          <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> доход</span>
          <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-red-500" /> расход</span>
          <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full border border-dashed border-sky-500" /> прогноз</span>
          <span className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full bg-surface-3" /> 0 трат</span>
        </div>
      </div>

      {/* Bottom sheet дня (useBackClose, T3.2.3) */}
      {selectedDay !== null && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50" onClick={() => setSelectedDay(null)}>
          <div
            className="safe-bottom max-h-[88dvh] w-full max-w-md overflow-y-auto rounded-t-2xl bg-surface p-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-lg font-semibold text-main">{selectedDay.slice(8, 10)}.{selectedDay.slice(5, 7)}.{selectedDay.slice(0, 4)}</h3>
              <button onClick={() => setSelectedDay(null)} className="text-faint" aria-label="Закрыть">✕</button>
            </div>
            <p className="mb-2 text-xs font-medium text-muted">Фактические операции</p>
            {dayTxs.length === 0 ? (
              <p className="py-2 text-center text-xs text-faint">Нет фактических операций</p>
            ) : (
              <div className="space-y-1.5">
                {(dayTxs as EnrichedTx[]).map((t) => (
                  <div key={t.id} className="flex items-center justify-between rounded-lg bg-surface-2 px-3 py-2 text-sm">
                    <span className="min-w-0 truncate text-main">{t.categoryName || t.description || "—"}</span>
                    <span className={`shrink-0 font-semibold tabular-nums ${t.type === "income" ? "text-emerald-600" : "text-red-500"}`}>
                      {t.type === "income" ? "+" : "−"}{fmtMoney(t.amountMinor, t.currency)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <p className="mb-2 mt-3 text-xs font-medium text-muted">Прогноз (регулярные платежи)</p>
            {dayForecast.length === 0 ? (
              <p className="py-2 text-center text-xs text-faint">Нет прогнозных платежей</p>
            ) : (
              <div className="space-y-1.5">
                {dayForecast.map((f) => (
                  <div key={`${f.ruleId}:${f.date}`} className="flex items-center justify-between rounded-lg border border-dashed border-sky-300 bg-surface-2 px-3 py-2 text-sm dark:border-sky-700">
                    <span className="min-w-0 truncate text-main">{f.description || "Платёж"}</span>
                    <span className={`shrink-0 font-semibold tabular-nums ${f.type === "income" ? "text-emerald-600" : "text-sky-600"}`}>
                      {f.type === "income" ? "+" : "−"}{fmtMoney(f.amountMinor, f.currency)}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <button
              onClick={() => setAddOpen(true)}
              className="mt-4 w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700"
            >
              + Добавить в этот день
            </button>
          </div>
        </div>
      )}

      {addOpen && selectedDay !== null && (
        <TransactionDialog
          open={addOpen}
          onClose={() => setAddOpen(false)}
          transaction={{
            type: "expense",
            amountMinor: 0,
            currency: baseCurrency,
            accountId: accounts[0]?.id ?? "",
            date: selectedDay,
            description: "",
          }}
          onSaved={() => {
            setAddOpen(false);
            setSelectedDay(null);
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
