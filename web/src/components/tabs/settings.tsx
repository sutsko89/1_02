"use client";

/**
 * Вкладка «Настройки» (v1.5):
 *  - день зарплаты FamilySettings.budgetPeriodStartDay (T1.5.1);
 *  - теги CRUD (T1.2.4) и архив категорий с разархивацией (T1.2.3);
 *  - бэкап JSON v2: { schemaVersion: 2, exportedAt, appVersion, sha256, data },
 *    восстановление с zod-валидацией, проверкой sha256, обязательным
 *    автобэкапом и режимами «Заменить всё» / «Объединить (LWW merge)» (T1.7);
 *  - импорт v2-simple (v1.4.1) и v1 (миграция) — как в Этапе 0;
 *  - тема, счета, базовая валюта, CSV-импорт, обновления, опасная зона.
 */
import { ReactNode, useCallback, useEffect, useState } from "react";
import { Select } from "@/components/ui";
import { AccountDialog } from "@/components/dialogs";
import { ConfirmHost, choiceRequest, confirmRequest, toast } from "@/components/feedback";
import { SyncSection } from "@/components/tabs/sync";
import { Account, Category, Tag } from "@/types-ui";
import { APP_VERSION, RELEASES_URL, UpdateInfo, checkForUpdates, startUpdate } from "@/domain/updates";
import { applyTheme } from "@/domain/theme";
import { CURRENCIES, formatMoney } from "@/domain/money";
import { importCsv } from "@/domain/csv";
import { buildBackupJson, parseBackup, restoreBackup, type RestoreMode } from "@/domain/backup";
import { localTodayIso } from "@/domain/format";
import { saveOrDownload } from "@/domain/bridge";
import { CATEGORY_COLORS } from "@/domain/category-visuals";
import {
  balancesForAccounts,
  clearAllData,
  listAccounts,
  listCategories,
  listTags,
  getRepoContext,
  saveAccount,
  saveCategory,
  saveFamilySettings,
  saveLocalSettings,
  saveTag,
  deleteTag,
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
  const [startDay, setStartDay] = useState(1);
  const [theme, setTheme] = useState<"light" | "dark" | "system">("system");
  const [lastBackup, setLastBackup] = useState<string | null>(null);
  const [accOpen, setAccOpen] = useState(false);
  const [accEditing, setAccEditing] = useState<Account | null>(null);
  const [csvReport, setCsvReport] = useState<CsvReport | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [archivedCategories, setArchivedCategories] = useState<Category[]>([]);
  const [updateState, setUpdateState] = useState<{ checking: boolean; result: UpdateInfo | null; checkedAt: string | null }>({
    checking: false,
    result: null,
    checkedAt: null,
  });

  const load = useCallback(async () => {
    const [accs, fs, local, tagList, cats] = await Promise.all([
      listAccounts(true),
      loadFamilySettings(getDb()),
      loadLocalSettings(getDb()),
      listTags(),
      listCategories({ activeOnly: false }),
    ]);
    setAccounts(accs);
    setBalances(await balancesForAccounts(accs));
    setBaseCurrency(fs.baseCurrency || "RUB");
    setStartDay(Math.min(Math.max(fs.budgetPeriodStartDay, 1), 28));
    setTheme(local.theme);
    setTags(tagList);
    setArchivedCategories(cats.filter((c) => c.isArchived));
    setLastBackup(null);
  }, []);

  useEffect(() => {
    load().catch(() => undefined);
  }, [load]);

  async function exportJson(): Promise<void> {
    const db = getDb();
    const payload = await buildBackupJson(db, APP_VERSION);
    const date = localTodayIso(); // v1.6.0: локальная дата в имени файла
    const mode = saveOrDownload(`kaznachei_backup_v2_${date}.json`, payload, "application/json");
    setLastBackup(new Date().toLocaleString("ru-RU"));
    toast(mode === "bridge" ? "Бэкап v2 сохранён в Downloads" : "Бэкап v2 скачан", "success");
  }

  async function doRestore(file: File, mode: RestoreMode): Promise<void> {
    try {
      const parsed = await parseBackup(await file.text());
      if (!parsed.integrityOk) {
        toast(`Целостность бэкапа нарушена: sha256 не совпал (${parsed.recomputedSha256.slice(0, 8)}…)`, "error", 5000);
        return;
      }
      const db = getDb();
      // T1.7.3 / v1.5.1: автобэкап собирается и СОХРАНЯЕТСЯ в Downloads ДО
      // начала восстановления — сбой посреди restore больше не оставит
      // пользователя без копии (раньше файл писался ПОСЛЕ restoreBackup,
      // и прерванное восстановление теряло и старые данные, и копию).
      const autoDate = localTodayIso(); // v1.6.0: локальная дата в имени файла
      const autoBackupJson = await buildBackupJson(db, APP_VERSION);
      saveOrDownload(`kaznachei_autobackup_${autoDate}.json`, autoBackupJson, "application/json");
      // v1.6.0: identity текущего устройства — fallback family_settings при
      // «Заменить всё» получает реальные deviceId/authorId вместо пустых строк.
      const identity = getRepoContext();
      const result = await restoreBackup(db, parsed.payload, mode, autoBackupJson, {
        deviceId: identity?.deviceId ?? "",
        authorId: identity?.authorId ?? "",
      });
      toast(
        mode === "replace"
          ? `Заменено записей: ${result.written}. Автобэкап сохранён в Downloads`
          : `Объединено записей: ${result.written}. Автобэкап сохранён в Downloads`,
        "success",
        4500,
      );
      await load();
    } catch (e) {
      toast(`Бэкап отклонён: ${e instanceof Error ? e.message : "неверный файл"}`, "error", 5000);
    }
  }

  async function importJson(file: File): Promise<void> {
    try {
      const raw = await file.text();
      const parsed = JSON.parse(raw) as {
        schemaVersion?: number;
        data?: Record<string, unknown[]>;
        version?: number;
        categories?: unknown[];
        transactions?: unknown[];
        settings?: unknown[];
        accounts?: unknown[];
        recurring?: unknown[];
      };
      // Формат v2 (с sha256) — через zod-валидацию и режимы восстановления.
      if (parsed.schemaVersion === 2) {
        // v1.6.1 (баг v1.6.0): раньше у confirmRequest «Отмена»/Esc/фон
        // запускали merge — восстановление нельзя было просто отменить.
        // Теперь три явных действия: Заменить / Объединить / Отмена.
        const choice = await choiceRequest({
          title: "Восстановить бэкап v2?",
          message: "Перед восстановлением будет автоматически сохранён текущий бэкап. Выберите режим.",
          choices: [
            { id: "replace", label: "Заменить всё", kind: "primary" },
            { id: "merge", label: "Объединить (LWW)" },
          ],
        });
        if (choice === "replace") {
          await doRestore(file, "replace");
          return;
        }
        if (choice === "merge") {
          await doRestore(file, "merge");
          return;
        }
        toast("Восстановление отменено — данные не менялись", "info", 3000);
        return;
      }
      // Упрощённый v2 из v1.4.1.
      if (parsed.version === 2 && parsed.data) {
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
        const db = getDb();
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
      // Формат v1.4.0 — миграция.
      if (Array.isArray(parsed.categories) && Array.isArray(parsed.transactions)) {
        const { importV1DumpIntoDb } = await import("@/db/db");
        await importV1DumpIntoDb(getDb(), {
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

  async function exportV1Snapshot(): Promise<void> {
    const json = await buildSnapshotJson(getDb());
    const date = localTodayIso(); // v1.6.0: локальная дата в имени файла
    const mode = saveOrDownload(`kaznachei_v1_snapshot_${date}.json`, json, "application/json");
    if (mode === "bridge") toast("Снимок v1 сохранён в Downloads", "success");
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
  const inputCls =
    "w-full rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none";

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

      {/* Этап 2: семья и синхронизация (T2.1–T2.6) */}
      <SyncSection />

      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">📅 Дата зарплаты</h2>
        <p className="mb-3 text-xs text-muted">
          День начала расчётного месяца для бюджетов (1–28). Прошлые закрытые периоды не пересчитываются.
        </p>
        <Select
          value={String(startDay)}
          onChange={(v) =>
            void (async () => {
              const day = Number(v);
              setStartDay(day);
              await saveFamilySettings({ budgetPeriodStartDay: day });
              toast(`Расчётный месяц начинается ${day}-го числа`, "success");
            })()
          }
          options={Array.from({ length: 28 }, (_, i) => ({
            value: String(i + 1),
            label: `${i + 1}-е число`,
          }))}
        />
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

      {/* Теги (T1.2.4) */}
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🏷️ Теги</h2>
        <p className="mb-3 text-xs text-muted">Метки для группировки трат (#отпуск, #ремонт); используются в форме ввода и фильтрах.</p>
        <div className="space-y-2">
          {tags.map((t) => (
            <div key={t.id} className="flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2">
              <span className="h-4 w-4 rounded-full" style={{ backgroundColor: t.color }} />
              <span className="min-w-0 flex-1 truncate text-sm text-main">#{t.name}</span>
              <button
                onClick={() =>
                  void (async () => {
                    if (
                      await confirmRequest({
                        title: `Удалить тег «#${t.name}»?`,
                        message: "Метка исчезнет из списков; ссылки в операциях останутся в истории.",
                        danger: true,
                      })
                    ) {
                      await deleteTag(t.id);
                      await load();
                      toast("Тег удалён", "success");
                    }
                  })()
                }
                className="p-1 text-faint active:text-red-500"
              >
                🗑
              </button>
            </div>
          ))}
          {tags.length === 0 && <p className="py-2 text-center text-sm text-faint">Тегов ещё нет</p>}
        </div>
        <TagCreateInline onCreated={load} />
      </section>

      {/* Архив категорий (T1.2.3) */}
      {archivedCategories.length > 0 && (
        <section className={sectionCls}>
          <h2 className="mb-1 text-base font-semibold text-main">📦 Архив категорий</h2>
          <p className="mb-3 text-xs text-muted">Категории скрыты из ввода, но видны в истории. Можно вернуть.</p>
          <div className="space-y-2">
            {archivedCategories.map((c) => (
              <div key={c.id} className="flex items-center justify-between rounded-lg bg-surface-2 px-3 py-2">
                <span className="min-w-0 truncate text-sm text-main">{c.name}</span>
                <button
                  onClick={() =>
                    void (async () => {
                      await saveCategory({ id: c.id, isArchived: false });
                      await load();
                      toast("Категория восстановлена", "success");
                    })()
                  }
                  className="rounded-lg bg-surface px-3 py-1.5 text-xs font-medium text-emerald-600 active:bg-surface-3"
                >
                  Разархивировать
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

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
            Экспорт бэкапа JSON v2 (с sha256)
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
              Восстановление из бэкапа (v2 / v1)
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
          <p className="text-xs text-faint">
            Бэкап v2 содержит {APP_VERSION}-структуру и sha256-контрольную сумму. Восстановление проверяет файл (zod +
            sha256), делает автобэкап текущих данных и предлагает режимы «Заменить всё» или «Объединить (LWW merge)».
          </p>
          <button onClick={() => void exportV1Snapshot()} className="w-full rounded-lg bg-surface-2 py-2.5 text-xs font-medium text-muted active:bg-surface-3">
            Скачать снимок старых данных v1 (если есть)
          </button>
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

/** Создание тега (имя + цвет из палитры). */
function TagCreateInline({ onCreated }: { onCreated: () => void }): ReactNode {
  const [name, setName] = useState("");
  const [color, setColor] = useState<string>(CATEGORY_COLORS[0]);
  const [error, setError] = useState("");
  return (
    <div className="mt-3">
      <div className="flex gap-2">
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Новый тег, напр. отпуск"
          maxLength={32}
          className="flex-1 rounded-lg border border-line-strong bg-surface px-3 py-2 text-sm text-main focus:border-emerald-500 focus:outline-none"
        />
        <button
          onClick={() =>
            void (async () => {
              setError("");
              try {
                await saveTag({ name, color });
                setName("");
                onCreated();
                toast("Тег создан", "success");
              } catch (e) {
                setError(e instanceof Error ? e.message : "Ошибка");
              }
            })()
          }
          className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white active:bg-emerald-700"
        >
          +
        </button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {CATEGORY_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setColor(c)}
            className={`h-6 w-6 rounded-full transition ${color === c ? "ring-2 ring-emerald-500 ring-offset-1" : ""}`}
            style={{ backgroundColor: c }}
            aria-label={c}
          />
        ))}
      </div>
      {error && <p className="mt-1 text-xs font-medium text-red-600">{error}</p>}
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
