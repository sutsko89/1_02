"use client";

/** Вкладка «Шаблоны»: повторяющиеся операции (RecurringRule v2) + быстрые шаблоны. */
import { ReactNode, useCallback, useEffect, useState } from "react";
import { RecurringDialog, TransactionDialog, applyTemplate } from "@/components/dialogs";
import { confirmRequest, toast } from "@/components/feedback";
import { Category, RecurringRule, TxInput } from "@/types-ui";
import { FREQUENCY_LABELS, todayIso } from "@/domain/format";
import { fmtMoney } from "@/domain/preferences";
import {
  deleteRecurringRule,
  deleteTemplate,
  listCategories,
  listRecurringRules,
  listTemplates,
  nextRecurringDate,
} from "@/db/repo";

type TemplateRow = {
  id: string;
  categoryName: string;
  description: string;
  amountMinor: number;
  currency: string;
  accountId: string;
  // v2.1.2 (P1 ревью v2.1.1): счёт зачисления шаблона перевода — раньше
  // терялся при открытии на редактирование (setTxEditing получал null,
  // и сохранение затирало toAccountId шаблона).
  toAccountId: string | null;
  categoryId: string | null;
  type: TxInput["type"];
};

export function TemplatesTab(): ReactNode {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [rules, setRules] = useState<RecurringRule[]>([]);
  const [categoryNames, setCategoryNames] = useState<Map<string, string>>(new Map());
  const [txOpen, setTxOpen] = useState(false);
  const [txEditing, setTxEditing] = useState<TxInput & { id?: string } | null>(null);
  const [recurringOpen, setRecurringOpen] = useState(false);
  const [recurringEditing, setRecurringEditing] = useState<RecurringRule | null>(null);
  const [nextDates, setNextDates] = useState<Map<string, string | null>>(new Map());

  const load = useCallback(async () => {
    const [tpl, rulesList, cats] = await Promise.all([
      listTemplates(),
      listRecurringRules(false),
      listCategories({ activeOnly: false }),
    ]);
    setCategoryNames(new Map(cats.map((c) => [c.id, c.name])));
    setRules(rulesList);
    // v1.5.1: «след.» — вычисленная ближайшая дата платежа (с учётом
    // endDate/skippedDates), а не статичный startDate правила.
    const today = todayIso();
    const nextMap = new Map<string, string | null>();
    for (const r of rulesList) {
      nextMap.set(r.id, await nextRecurringDate(r, today));
    }
    setNextDates(nextMap);
    setTemplates(
      tpl.map((t) => ({
        id: t.id,
        categoryName: t.categoryId ? cats.find((c) => c.id === t.categoryId)?.name ?? "" : "",
        description: t.description,
        amountMinor: t.amountMinor,
        currency: t.currency,
        accountId: t.accountId,
        toAccountId: t.toAccountId, // v2.1.2 (P1): не теряем счёт зачисления перевода
        categoryId: t.categoryId,
        type: t.type,
      })),
    );
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  // v1.5.1: быстрый ввод «+» с любой вкладки — перечитываем данные по событию
  // (раньше событие kaznachei-data-changed слушала только вкладка «Операции»).
  useEffect(() => {
    const onDataChanged = () => void load().catch(() => undefined);
    window.addEventListener("kaznachei-data-changed", onDataChanged);
    return () => window.removeEventListener("kaznachei-data-changed", onDataChanged);
  }, [load]);

  return (
    <div className="mx-auto max-w-md px-4 py-4">
      <section className="mb-6">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-base font-semibold text-main">🔄 Повторяющиеся</h2>
          <button
            onClick={() => {
              setRecurringEditing(null);
              setRecurringOpen(true);
            }}
            className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white active:bg-emerald-700"
          >
            + Добавить
          </button>
        </div>
        <p className="mb-3 text-sm text-muted">Создаются автоматически (зарплата, ЖКХ, подписки)</p>
        <div className="space-y-2">
          {rules.length === 0 && (
            <p className="py-6 text-center text-sm text-faint">
              Нет повторяющихся операций. Добавьте первую — приложение само создаст операции по графику.
            </p>
          )}
          {rules.map((r) => (
            <div key={r.id} className="rounded-xl bg-surface p-3 shadow-sm">
              <div className="flex items-center gap-3">
                <div
                  className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                    r.type === "income"
                      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                      : "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                  }`}
                >
                  {r.type === "income" ? "+" : "−"}
                </div>
                <div
                  className="min-w-0 flex-1 cursor-pointer"
                  onClick={() => {
                    setRecurringEditing(r);
                    setRecurringOpen(true);
                  }}
                >
                  <p className="truncate text-sm font-medium text-main">
                    {r.description || (r.categoryId ? categoryNames.get(r.categoryId) ?? "—" : "—")}
                  </p>
                  <p className="truncate text-xs text-muted">
                    {FREQUENCY_LABELS[r.frequency] ?? r.frequency}
                    {(r.interval ?? 1) > 1 ? ` ×${r.interval}` : ""} · след.: {nextDates.get(r.id) ?? "—"}
                    {r.endDate ? ` · до ${r.endDate}` : ""}
                    {r.isPaused ? " · пауза" : ""}
                  </p>
                </div>
                <div className="text-right">
                  <p className={`text-sm font-semibold ${r.type === "income" ? "text-emerald-600" : "text-red-500"}`}>
                    {fmtMoney(r.amountMinor, r.currency)}
                  </p>
                </div>
                <button
                  onClick={() =>
                    void (async () => {
                      if (
                        await confirmRequest({
                          title: `Удалить повтор «${r.description || "без описания"}»?`,
                          message: "Новые операции по этому графику создаваться не будут.",
                          danger: true,
                        })
                      ) {
                        // v2.1.2 (P2): async-мутации БД в try/catch с toast-ошибкой.
                        try {
                          await deleteRecurringRule(r.id);
                          await load();
                          toast("Повтор удалён", "success");
                        } catch (e) {
                          toast(e instanceof Error ? e.message : "Не удалось удалить повтор", "error");
                        }
                      }
                    })()
                  }
                  className="ml-1 p-1 text-faint active:text-red-500"
                >
                  🗑
                </button>
              </div>
              {/* T1.4.3: Пауза/Возобновить · Пропустить ближайший · Применить сейчас */}
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  onClick={() =>
                    void (async () => {
                      // v2.1.2 (P2): async-мутации БД в try/catch с toast-ошибкой.
                      try {
                        const { saveRecurringRule } = await import("@/db/repo");
                        await saveRecurringRule({ id: r.id, isPaused: !r.isPaused });
                        await load();
                        toast(r.isPaused ? "Возобновлено" : "На паузе", "success");
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось изменить паузу", "error");
                      }
                    })()
                  }
                  className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs font-medium text-main active:bg-surface-3"
                >
                  {r.isPaused ? "▶ Возобновить" : "⏸ Пауза"}
                </button>
                <button
                  onClick={() =>
                    void (async () => {
                      try {
                        const { skipNextRecurring } = await import("@/db/repo");
                        const date = await skipNextRecurring(r.id, todayIso());
                        await load();
                        toast(date ? `Ближайший платёж ${date} пропущен` : "Нет будущих платежей", date ? "success" : "info");
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось пропустить платёж", "error");
                      }
                    })()
                  }
                  className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs font-medium text-main active:bg-surface-3"
                >
                  ⤼ Пропустить
                </button>
                <button
                  onClick={() =>
                    void (async () => {
                      try {
                        const { applyRecurringNow } = await import("@/db/repo");
                        const tx = await applyRecurringNow(r.id, todayIso());
                        await load();
                        toast(tx ? `Создано на ${tx.date}` : "Нет будущих платежей", tx ? "success" : "info");
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось создать платёж", "error");
                      }
                    })()
                  }
                  className="rounded-lg bg-surface-2 px-2.5 py-1.5 text-xs font-medium text-main active:bg-surface-3"
                >
                  ⚡ Применить сейчас
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      <section>
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-base font-semibold text-main">📋 Шаблоны</h2>
          <button
            onClick={() => {
              setTxEditing(null);
              setTxOpen(true);
            }}
            className="rounded-lg bg-emerald-600 px-3 py-2 text-sm font-semibold text-white active:bg-emerald-700"
          >
            + Добавить
          </button>
        </div>
        <p className="mb-3 text-sm text-muted">Быстрое создание операции в один тап («Кофе 250»)</p>
        <div className="space-y-2">
          {templates.length === 0 && (
            <p className="py-6 text-center text-sm text-faint">
              Нет шаблонов. Создайте первый, чтобы быстро повторять типовые операции.
            </p>
          )}
          {templates.map((t) => (
            <div key={t.id} className="flex items-center gap-3 rounded-xl bg-surface p-3 shadow-sm">
              <div
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                  t.type === "income"
                    ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"
                    : "bg-red-100 text-red-700 dark:bg-red-950/60 dark:text-red-300"
                }`}
              >
                {t.type === "income" ? "+" : "−"}
              </div>
              <div
                className="min-w-0 flex-1 cursor-pointer"
                onClick={() => {
                  setTxEditing({
                    id: t.id,
                    type: t.type,
                    amountMinor: t.amountMinor,
                    currency: t.currency,
                    accountId: t.accountId,
                    toAccountId: t.toAccountId, // v2.1.2 (P1): раньше терялся (был null)
                    categoryId: t.categoryId,
                    date: "",
                    description: t.description,
                  });
                  setTxOpen(true);
                }}
              >
                <p className="truncate text-sm font-medium text-main">{t.categoryName || "—"}</p>
                <p className="truncate text-xs text-muted">{t.description || "без описания"}</p>
              </div>
              <div className="text-right">
                <p className={`text-sm font-semibold ${t.type === "income" ? "text-emerald-600" : "text-red-500"}`}>
                  {fmtMoney(t.amountMinor, t.currency)}
                </p>
              </div>
              <button
                onClick={() =>
                  void (async () => {
                    const tpl = templates.find((x) => x.id === t.id);
                    if (
                      await confirmRequest({
                        title: `Удалить шаблон «${tpl?.description || tpl?.categoryName || "без описания"}»?`,
                        danger: true,
                      })
                    ) {
                      // v2.1.2 (P2): async-мутация в try/catch с toast-ошибкой.
                      try {
                        await deleteTemplate(t.id);
                        await load();
                        toast("Шаблон удалён", "success");
                      } catch (e) {
                        toast(e instanceof Error ? e.message : "Не удалось удалить шаблон", "error");
                      }
                    }
                  })()
                }
                className="ml-1 p-1 text-faint active:text-red-500"
              >
                🗑
              </button>
            </div>
          ))}
        </div>
      </section>

      <TransactionDialog
        open={txOpen}
        onClose={() => setTxOpen(false)}
        transaction={txEditing}
        isTemplateMode
        onSaved={load}
      />
      <RecurringDialog
        open={recurringOpen}
        onClose={() => setRecurringOpen(false)}
        recurring={recurringEditing}
        onSaved={load}
      />
    </div>
  );
}

export { applyTemplate, listCategories as _listCategories };
