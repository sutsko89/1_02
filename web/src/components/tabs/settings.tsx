"use client";

/** Вкладка «Настройки» (реплика v1.4.0 + экспорт/импорт v2 и миграция v1-бэкапов). */
import { ReactNode, useCallback, useEffect, useState } from "react";
import { Select } from "@/components/ui";
import { AccountDialog } from "@/components/dialogs";
import { ConfirmHost, confirmRequest, toast } from "@/components/feedback";
import { Account, EnrichedTx } from "@/types-ui";
import { APP_VERSION, RELEASES_URL, UpdateInfo, checkForUpdates, startUpdate } from "@/domain/updates";
import { applyTheme } from "@/domain/theme";
import { CURRENCIES, formatMoney } from "@/domain/money";
import { importCsv } from "@/domain/csv";
import { saveOrDownload } from "@/domain/bridge";
import {
  balancesForAccounts,
  clearAllData,
  listAccounts,
  saveAccount,
  saveFamilySettings,
  saveLocalSettings,
} from "@/db/repo";
import {
  buildSnapshotJson,
  deleteDatabase,
  getAll,
  importV1DumpIntoDb,
  loadFamilySettings,
  loadLocalSettings,
  putMany,
  STORE,
} from "@/db/db";

const THEME_OPTIONS = [
  { value: "light", label: "☀️ Светлая" },
  { value: "dark", label: "🌙 Тёмная" },
  { value: "system", label: "🌗 Как в системе" },
] as const;

interface CsvReport {
  imported: number;
  skipped: number;
  categoriesCreated: number;
  errors: string[];
}

export function SettingsTab(): ReactNode {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [balances, setBalances] = useState<Map<string, number>>(new Map());
  const [baseCurrency, setBaseCurrency] = useState("RUB");
  const [theme, setTheme] = useState<"light" | "dark" | "system">("system");
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);
  const [csvReport, setCsvReport] = useState<CsvReport | null>(null);
  const [updateState, setUpdateState] = useState<{ checking: boolean; result: UpdateInfo | null; checkedAt: string | null }>({
    checking: false,
    result: null,
    checkedAt: null,
  });

  const load = useCallback(async () => {
    const [accs, fs, local] = await Promise.all([listAccounts(true), loadFamilySettings(getDb()), loadLocalSettings(getDb())]);
    setAccounts(accs);
    setBalances(await balancesForAccounts(accs));
    setBaseCurrency(fs.baseCurrency || "RUB");
    setTheme(local.theme);
    setLastBackup(null);
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  async function exportJson(): Promise<void> {
    const db = getDb();
    const local = await loadLocalSettings(db);
    const data = {
      accounts: await getAll<Account>(db, STORE.accounts),
      categories: await getAll(db, STORE.categories),
      transactions: await getAll(db, STORE.transactions),
      recurring_rules: await getAll(db, STORE.recurringRules),
      budgets: await getAll(db, STORE.budgets),
      templates: await getAll(db, STORE.templates),
      members: await getAll(db, STORE.members),
      devices: await getAll(db, STORE.devices),
      family_settings: await getAll(db, STORE.familySettings),
      local_device_settings: await getAll(db, STORE.localSettings),
    };
    const payload = JSON.stringify({ version: 2, exportedAt: new Date().toISOString(), data }, null, 2);
    const date = new Date().toISOString().slice(0, 10);
    const mode = saveOrDownload(`kaznachei_backup_${date}.json`, payload, "application/json");
    void local;
    toast(
      mode === "bridge" ? "Бэкап сохранён в Downloads" : "Бэкап скачан",
      "success",
    );
  }

  async function exportV1Snapshot(): Promise<void> {
    const json = await buildSnapshotJson(getDb());
    const date = new Date().toISOString().slice(0, 10);
    const mode = saveOrDownload(`kaznachei_v1_snapshot_${date}.json`, json, "application/json");
    if (mode === "bridge") toast("Снимок v1 сохранён в Downloads", "success");
  }

  async function importJson(file: File): Promise<void> {
    if (
      !(await confirmRequest({
        title: "Заменить все данные?",
        message: "Импорт удалит текущие счета, категории и операции и вставит данные из файла.",
        confirmLabel: "Заменить",
        danger: true,
      }))
    ) {
      return;
    }
    try {
      const parsed = JSON.parse(await file.text()) as {
        version?: number;
        data?: Record<string, unknown[]>;
        categories?: unknown[];
        transactions?: unknown[];
        settings?: unknown[];
        accounts?: unknown[];
        recurring?: unknown[];
      };
      const db = getDb();
      if (parsed.version === 2 && parsed.data) {
        for (const store of Object.values(STORE)) await clearStoreExport(db, store);
        const d = parsed.data;
        await putMany(db, STORE.accounts, d.accounts ?? []);
        await putMany(db, STORE.categories, d.categories ?? []);
        await putMany(db, STORE.transactions, d.transactions ?? []);
        await putMany(db, STORE.recurringRules, d.recurring_rules ?? []);
        await putMany(db, STORE.budgets, d.budgets ?? []);
        await putMany(db, STORE.templates, d.templates ?? []);
        await putMany(db, STORE.members, d.members ?? []);
        await putMany(db, STORE.devices, d.devices ?? []);
        await putMany(db, STORE.familySettings, d.family_settings ?? []);
        await putMany(db, STORE.localSettings, d.local_device_settings ?? []);
        toast("Данные импортированы. Перезапустите приложение", "success", 4000);
        await load();
        return;
      }
      if (Array.isArray(parsed.categories) && Array.isArray(parsed.transactions)) {
        // Формат v1.4.0 — прогоняем через ту же миграцию, что и при старте (T0.5).
        const { importV1DumpIntoDb } = await import("@/db/db");
        await importV1DumpIntoDb(db, {
          accounts: (parsed.accounts ?? []) as never[],
          categories: parsed.categories as never[],
          transactions: parsed.transactions as never[],
          settings: (parsed.settings ?? []) as never[],
          recurring: (parsed.recurring ?? []) as never[],
        });
        toast("Данные v1 импортированы (мигрированы в v2). Перезапустите приложение", "success", 4000);
        await load();
        return;
      }
      toast("Ошибка импорта: неверный файл", "error", 4000);
    } catch (e) {
      toast(`Ошибка импорта: ${e instanceof Error ? e.message : "неверный файл"}`, "error", 4000);
    }
  }

  async function runUpdateCheck(): Promise<void> {
    setUpdateState({ checking: true, result: null, checkedAt: null });
    const result = await checkForUpdates();
    setUpdateState({
      checking: false,
      result,
      checkedAt: new Date().toLocaleString("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }),
    });
  }

  const sectionCls = "rounded-xl bg-surface p-4 shadow-sm";

  return (
    <div className="mx-auto max-w-md space-y-4 px-4 py-4">
      <section className={sectionCls}>
        <h2 className="mb-3 text-base font-semibold text-main">🎨 Внешний вид</h2>
        <div className="grid grid-cols-3 gap-2">
          {THEME_OPTIONS.map((o) => (
            <button
              key={o.value}
              onClick={() =>
                void (async () => {
                  setTheme(o.value);
                  applyTheme(o.value);
                  await saveLocalSettings({ theme: o.value });
                })()
              }
              className={`rounded-lg py-2.5 text-sm font-medium transition ${
                theme === o.value ? "bg-emerald-600 text-white" : "bg-surface-2 text-muted active:bg-surface-3"
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </section>

      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-main">💳 Счета</h2>
          <button
            onClick={() => {
              setAccEditing(null);
              setAccOpen(true);
            }}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-semibold text-white active:bg-emerald-700"
          >
            + Счёт
          </button>
        </div>
        <div className="space-y-2">
          {accounts.length === 0 && <p className="py-3 text-center text-sm text-faint">Счетов нет</p>}
          {accounts.map((a) => (
            <div key={a.id} className="flex items-center gap-3 rounded-lg bg-surface-2 px-3 py-2">
              <span className="text-xl">{a.icon}</span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium text-main">
                  {a.name}
                  {!a.isArchived ? "" : <span className="text-xs text-faint"> · неактивен</span>}
                </p>
                <p className="text-xs text-muted">{formatMoney(balances.get(a.id) ?? 0, a.currency)}</p>
              </div>
              <button
                onClick={() => {
                  setAccEditing(a);
                  setAccOpen(true);
                }}
                className="p-1 text-faint active:text-muted"
                title="Редактировать"
              >
                ✏️
              </button>
              <button
                onClick={() =>
                  void (async () => {
                    if (
                      await confirmRequest({
                        title: `Удалить счёт «${a.name}»?`,
                        message: "Операции сохранятся, но счёт будет помечен удалённым.",
                        danger: true,
                      })
                    ) {
                      await saveAccount({ id: a.id, isArchived: true });
                      await load();
                      toast("Счёт удалён", "success");
                    }
                  })()
                }
                className="p-1 text-faint active:text-red-500"
                title="Удалить"
              >
                🗑
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">💱 Базовая валюта</h2>
        <p className="mb-3 text-xs text-muted">Используется для отображения сумм по умолчанию</p>
        <Select
          value={baseCurrency}
          onChange={(v) =>
            void (async () => {
              setBaseCurrency(v);
              await saveFamilySettings({ baseCurrency: v });
            })()
          }
          options={CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} · ${c.symbol}`, hint: c.label }))}
        />
      </section>

      <section className={sectionCls}>
        <h2 className="mb-3 text-base font-semibold text-main">💾 Данные и резервные копии</h2>
        <div className="space-y-2">
          <button
            onClick={() => void exportJson()}
            className="w-full rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3"
          >
            Экспорт бэкапа в JSON
          </button>
          <div className="block">
            <input
              type="file"
              accept="application/json,.json"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void importJson(file).finally(() => (e.target.value = ""));
              }}
              className="hidden"
              id="import-json"
            />
            <label
              htmlFor="import-json"
              className="block w-full cursor-pointer rounded-lg bg-surface-2 py-2.5 text-center text-sm font-medium text-main active:bg-surface-3"
            >
              Импорт бэкапа из JSON
            </label>
          </div>
          <div className="block">
            <input
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void (async () => {
                  try {
                    const accountsNow = await listAccounts();
                    const defaultAccount = accountsNow[0]?.id ?? "";
                    const report = await importCsv(await file.text(), defaultAccount);
                    setCsvReport(report);
                  } catch (err) {
                    toast(`Ошибка импорта: ${err instanceof Error ? err.message : "неверный файл"}`, "error", 4000);
                  } finally {
                    e.target.value = "";
                  }
                })();
              }}
              className="hidden"
              id="import-csv"
            />
            <label
              htmlFor="import-csv"
              className="block w-full cursor-pointer rounded-lg bg-surface-2 py-2.5 text-center text-sm font-medium text-main active:bg-surface-3"
            >
              Импорт операций из CSV
            </label>
          </div>
          {csvReport && (
            <div className="rounded-lg bg-surface-2 p-3 text-xs">
              <p className="font-medium text-main">
                CSV: импортировано {csvReport.imported}, пропущено {csvReport.skipped}
                {csvReport.categoriesCreated > 0 && `, создано категорий: ${csvReport.categoriesCreated}`}
              </p>
              {csvReport.errors.length > 0 && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-muted">Подробнее ({csvReport.errors.length})</summary>
                  <ul className="mt-1 max-h-32 overflow-y-auto text-faint">
                    {csvReport.errors.slice(0, 20).map((err, i) => (
                      <li key={i}>· {err}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
          <p className="text-xs text-faint">
            {lastBackup
              ? `Последний бэкап: ${lastBackup}. Не забывайте делать копию раз в месяц.`
              : "Бэкапов ещё не было. Рекомендуем сохранять копию раз в месяц."}
          </p>
          <p className="text-xs text-faint">Формат CSV: Дата;Тип;Категория;Сумма;Валюта;Счёт;Комментарий (как в экспорте).</p>
        </div>
      </section>

      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🔄 Обновления</h2>
        <p className="mb-3 text-xs text-muted">
          Текущая версия: v{APP_VERSION}. Проверка ищет новый релиз на GitHub.
        </p>
        <button
          onClick={() => void runUpdateCheck()}
          disabled={updateState.checking}
          className="w-full rounded-lg bg-surface-2 py-2.5 text-sm font-medium text-main active:bg-surface-3 disabled:opacity-60"
        >
          {updateState.checking ? "Проверяем…" : "Проверить обновления"}
        </button>
        {updateState.result && (
          <div
            className={`mt-3 rounded-lg p-3 text-sm ${
              updateState.result.status === "update-available"
                ? "bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300"
                : updateState.result.status === "error"
                  ? "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-400"
                  : "bg-surface-2 text-main"
            }`}
          >
            {updateState.result.status === "update-available" && (
              <>
                <p className="font-semibold">Доступна новая версия: v{updateState.result.latest}</p>
                {updateState.result.publishedAt && (
                  <p className="mt-0.5 text-xs opacity-80">
                    Опубликовано:{" "}
                    {new Date(updateState.result.publishedAt).toLocaleDateString("ru-RU", {
                      day: "numeric",
                      month: "long",
                      year: "numeric",
                    })}
                  </p>
                )}
                {updateState.result.notes && (
                  <p className="mt-1 whitespace-pre-line text-xs opacity-90">
                    {updateState.result.notes.length >= 500 ? `${updateState.result.notes}…` : updateState.result.notes}
                  </p>
                )}
                <button
                  onClick={() =>
                    void (async () => {
                      const error = await startUpdate(updateState.result!);
                      if (error === null) return;
                      if (error === "ok") {
                        toast("Скачивание началось. Установщик откроется автоматически", "success", 4500);
                      } else {
                        toast(error || "Не удалось начать скачивание", "error", 4000);
                      }
                    })()
                  }
                  className="mt-2 w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700"
                >
                  ⬇ Скачать и установить
                </button>
                <p className="mt-2 text-xs opacity-80">
                  Обновление проверяется по SHA-256 из checksums.txt релиза.{" "}
                  <a href={updateState.result.url || RELEASES_URL} className="underline">
                    Страница релиза
                  </a>
                </p>
              </>
            )}
            {updateState.result.status === "up-to-date" && (
              <p className="font-medium">
                ✅ У вас последняя версия{updateState.result.latest ? ` (v${updateState.result.latest})` : ""}
              </p>
            )}
            {updateState.result.status === "error" && <p className="font-medium">⚠️ {updateState.result.message}</p>}
            {updateState.checkedAt && <p className="mt-1 text-xs text-faint">Проверено: {updateState.checkedAt}</p>}
          </div>
        )}
      </section>

      <section className={sectionCls}>
        <h2 className="mb-3 text-base font-semibold text-red-600">⚠️ Опасная зона</h2>
        <button
          onClick={() =>
            void (async () => {
              if (
                await confirmRequest({
                  title: "Удалить ВСЕ данные?",
                  message: "Счета, категории, операции и повторы будут потеряны навсегда. Это действие необратимо.",
                  confirmLabel: "Удалить всё",
                  danger: true,
                })
              ) {
                await clearAllData();
                await deleteDatabase();
                toast("Данные удалены. Перезапустите приложение", "success", 4000);
              }
            })()
          }
          className="w-full rounded-lg bg-red-50 py-2.5 text-sm font-medium text-red-600 active:bg-red-100 dark:bg-red-950/40 dark:text-red-400"
        >
          Удалить все данные
        </button>
      </section>

      <p className="pt-2 text-center text-xs text-faint">
        Казначей v{APP_VERSION} · данные хранятся локально на устройстве ·{" "}
        <a href={RELEASES_URL} className="underline">
          GitHub
        </a>
      </p>
      <AccountDialog open={accOpen} onClose={() => setAccOpen(false)} account={accEditing} onSaved={load} />
    </div>
  );
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта");
  return globalThis.__kaznacheiDb;
}

async function clearStoreExport(db: IDBDatabase, store: string): Promise<void> {
  const tx = db.transaction(store, "readwrite");
  tx.objectStore(store).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export { ConfirmHost };
export type { EnrichedTx };
