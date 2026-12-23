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
import { TemplatesTab } from "@/components/tabs/templates";
import { pickRate, toRateLike } from "@/domain/rates";
import { budgetsForMonth, currentBudgetMonthKey, listExchangeRates, saveManualRate, resetRateToAuto, updateAutoRates, recalcCurrentPeriodBudgets } from "@/db/repo";
import { haptic, isHapticsEnabled, isHideAmounts } from "@/domain/preferences";
import { Account, Category, Tag } from "@/types-ui";
import { APP_VERSION, RELEASES_URL, UpdateInfo, checkForUpdates, startUpdate } from "@/domain/updates";
import { applyTheme } from "@/domain/theme";
import { CURRENCIES } from "@/domain/money";
import { fmtMoney, setHapticsEnabled, setHideAmounts } from "@/domain/preferences";
import { importCsv } from "@/domain/csv";
import { buildBackupJson, parseBackup, restoreBackup, MAX_BACKUP_JSON_BYTES, type RestoreMode } from "@/domain/backup";
import { localTodayIso } from "@/domain/format";
import { getBridge, saveOrDownload } from "@/domain/bridge";
import { SECRET_FAMILY_KEY, SECRET_GDRIVE_REFRESH_TOKEN, SECRET_GDRIVE_ROOT_FOLDER_ID, SECRET_WEBDAV_CREDS } from "@/domain/sync/service";
import { notifyDataChanged, STORE, StoreName } from "@/db/db";
import { createPinSecret, validatePinFormat, verifyPin, pinLockAfterFailure, pinLockSecondsLeft, isPinLocked } from "@/domain/pin";
import { pushReminderState, scheduleNotificationsPass } from "@/domain/notifications";
import type { LocalDeviceSettings, PinSecret } from "@/db/schema";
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
  // T3.7: тактильный отклик и «Скрыть суммы» (LocalDeviceSettings).
  const [hapticsOn, setHapticsOn] = useState(true);
  const [hideOn, setHideOn] = useState(false);
  // T3.1: «Шаблоны и регулярные» доступны из Настроек (вкладка templates.tsx
  // сохранена, потеряна только нижняя вкладка).
  const [templatesOpen, setTemplatesOpen] = useState(false);
  // T3.6: курсы валют.
  const [rates, setRates] = useState<Awaited<ReturnType<typeof listExchangeRates>>>([]);
  const [ratesUpdating, setRatesUpdating] = useState(false);
  // v2.0.0 (T4.1): «Безопасность» — строго локальные настройки блокировки.
  const [pinEnabled, setPinEnabled] = useState(false);
  const [hasPin, setHasPin] = useState(false);
  const [biometricOn, setBiometricOn] = useState(false);
  const [bioAvailable, setBioAvailable] = useState<string>("unsupported");
  const [autoLockSec, setAutoLockSec] = useState<0 | 60 | 300>(0);
  const [pinSetupOpen, setPinSetupOpen] = useState(false);
  const [pin1, setPin1] = useState("");
  const [pin2, setPin2] = useState("");
  const [pinError, setPinError] = useState<string | null>(null);
  // v2.0.1: текущий ПИН обязателен перед сменой/отключением блокировки;
  // секрет текущего ПИНа (для verifyPin) держим в состоянии.
  const [pinCurrent, setPinCurrent] = useState("");
  const [pinDisableOpen, setPinDisableOpen] = useState(false);
  const [pinSecret, setPinSecret] = useState<PinSecret | null>(null);
  // v2.0.0 (T4.2): «Уведомления» — двухканальные локальные уведомления.
  const [reminderCfg, setReminderCfg] = useState<LocalDeviceSettings["reminderConfig"] | null>(null);
  const [manualFrom, setManualFrom] = useState("USD");
  const [manualTo, setManualTo] = useState("RUB");
  const [manualRate, setManualRate] = useState("");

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
    // T3.7/T3.6: зеркала настроек + актуальные курсы
    setHapticsOn(isHapticsEnabled());
    setHideOn(isHideAmounts());
    listExchangeRates().then(setRates).catch(() => undefined);
    // v2.0.0 (T4.1): конфиг блокировки + доступность биометрии (мост v2.0.0).
    setPinEnabled(local.pinEnabled === true);
    setHasPin(!!local.pin);
    setPinSecret(local.pin ?? null);
    setBiometricOn(local.biometricEnabled === true);
    setAutoLockSec((local.autoLockSeconds ?? 0) as 0 | 60 | 300);
    setReminderCfg(local.reminderConfig ?? null);
    const bridge = getBridge();
    if (bridge && typeof bridge.isBiometricAvailable === "function") {
      try {
        setBioAvailable(bridge.isBiometricAvailable() ?? "error");
      } catch {
        setBioAvailable("error");
      }
    } else {
      setBioAvailable("unsupported");
    }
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
      // v2.1.0 (A8): лимит размера ДО JSON.parse (защита от OOM-краха вкладки).
      if (new TextEncoder().encode(raw).length > MAX_BACKUP_JSON_BYTES) {
        throw new Error(`файл больше ${Math.round(MAX_BACKUP_JSON_BYTES / (1024 * 1024))} МБ`);
      }
      const parsed = JSON.parse(raw) as {
        schemaVersion?: number;
        data?: Record<string, unknown[]>;
        version?: number;
        categories?: unknown[];
        transactions?: unknown[];
        settings?: unknown[];
        accounts?: unknown[];
        recurring?: unknown[];
        tags?: unknown[];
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
        // v2.1.0 (A8): ВАЛИДАЦИЯ ДО ОЧИСТКИ — неполный/битый файл безопасно
        // отклоняется без изменения БД (раньше все store очищались ДО
        // какой-либо проверки содержимого, и файл без transactions оставлял
        // пустую базу).
        const d = parsed.data;
        const entityArrays: Array<[StoreName, unknown[]]> = [
          [STORE.accounts, d.accounts ?? []],
          [STORE.categories, d.categories ?? []],
          [STORE.transactions, d.transactions ?? []],
          [STORE.recurringRules, d.recurring_rules ?? []],
          [STORE.budgets, d.budgets ?? []],
          [STORE.templates, d.templates ?? []],
          [STORE.members, d.members ?? []],
          [STORE.devices, d.devices ?? []],
          [STORE.familySettings, d.family_settings ?? []],
        ];
        const tagsArray = d.tags;
        if (tagsArray !== undefined && !Array.isArray(tagsArray)) {
          throw new Error("поле «tags» в файле не массив");
        }
        for (const [store, items] of entityArrays) {
          if (!Array.isArray(items)) throw new Error(`«${store}» в файле не массив`);
          for (const item of items) {
            const id = (item as { id?: unknown } | null)?.id;
            if (typeof item !== "object" || item === null || typeof id !== "string" || id.length === 0) {
              throw new Error(`«${store}»: запись без непустого id`);
            }
          }
        }
        if (
          !(await confirmRequest({
            title: "Заменить все данные?",
            message: "Импорт удалит текущие счета, категории и операции и вставит данные из файла. Сначала будет сохранён автобэкап.",
            confirmLabel: "Заменить",
            danger: true,
          }))
        ) {
          return;
        }
        const db = getDb();
        // v2.1.0 (A8): автобэкап текущего состояния ДО записи (как у restore).
        const autoDate = localTodayIso();
        const autoBackupJson = await buildBackupJson(db, APP_VERSION);
        saveOrDownload(`kaznachei_autobackup_${autoDate}.json`, autoBackupJson, "application/json");
        // v2.1.0 (A8): ОДНА readwrite-транзакция (очистка + запись) — сбой
        // посреди импорта больше не оставляет БД наполовину очищенной.
        // local_device_settings НЕ трогается: идентичность устройства, ПИН и
        // настройки блокировки/уведомлений переживают импорт.
        const storesInTx: StoreName[] = [...entityArrays.map(([s]) => s), STORE.tags, STORE.syncOutbox];
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(storesInTx, "readwrite");
          const os = (s: StoreName) => tx.objectStore(s);
          for (const s of storesInTx) os(s).clear();
          for (const [s, items] of entityArrays) {
            for (const item of items as Record<string, unknown>[]) os(s).put(item);
          }
          if (Array.isArray(tagsArray)) {
            for (const item of tagsArray as Record<string, unknown>[]) os(STORE.tags).put(item);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error);
        });
        // v2.1.0 (A8): событие для вкладок и кэша снимка транзакций.
        notifyDataChanged();
        toast("Данные импортированы. Перезапустите приложение", "success", 4000);
        await load();
        return;
      }
      // Формат v1.4.0 — миграция.
      if (Array.isArray(parsed.categories) && Array.isArray(parsed.transactions)) {
        // v2.1.0 (A8): подтверждение + автобэкап текущего состояния ДО миграции
        // + событие обновления данных после записи (раньше импорт v1 шёл без
        // подтверждения и без копии).
        if (
          !(await confirmRequest({
            title: "Импортировать данные v1?",
            message: "Данные из файла v1.4.0 будут мигрированы в формат v2. Сначала будет сохранён автобэкап текущих данных.",
            confirmLabel: "Импортировать",
            danger: true,
          }))
        ) {
          return;
        }
        const db = getDb();
        const autoDate = localTodayIso();
        const autoBackupJson = await buildBackupJson(db, APP_VERSION);
        saveOrDownload(`kaznachei_autobackup_${autoDate}.json`, autoBackupJson, "application/json");
        await importV1DumpIntoDb(db, {
          accounts: (parsed.accounts ?? []) as never[],
          categories: parsed.categories as never[],
          transactions: parsed.transactions as never[],
          settings: (parsed.settings ?? []) as never[],
          recurring: (parsed.recurring ?? []) as never[],
        });
        notifyDataChanged();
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

  /**
   * Смена базовой валюты (T3.6.3): история НЕ переписывается; лимиты
   * ТЕКУЩЕГО периода — по явному выбору «Оставить / Пересчитать».
   * v1.8.1 (P1.5): при ОТСУТСТВИИ курса old→next пересчёт невозможен —
   * предупреждаем и оставляем только вариант «Оставить в старой валюте»
   * (раньше тихо применялся курс 1 и лимиты портились).
   */
  async function changeBaseCurrency(next: string): Promise<void> {
    if (next === baseCurrency) return;
    const old = baseCurrency;
    const ok = await confirmRequest({
      title: `Сменить базовую валюту на ${next}?`,
      message: "Старые операции сохранят свои курсы. Отчёты периодов с другой базовой валютой будут пересчитаны по текущему курсу.",
      confirmLabel: "Сменить",
    });
    if (!ok) return;
    let recalc = false;
    let recalcRate: number | null = null;
    try {
      const monthKey = await currentBudgetMonthKey();
      const currentBudgets = await budgetsForMonth(monthKey);
      if (currentBudgets.some((b) => b.currency === old)) {
        const rate = pickRate((await listExchangeRates()).map(toRateLike), old, next);
        if (rate === null) {
          await choiceRequest({
            title: "Курс не найден",
            message: `Нет курса ${old} → ${next}: задайте его ниже в разделе «Курсы валют» (или обновите авто-курсы ЦБ РФ). Лимиты текущего периода останутся в ${old} — пересчитать можно позже после появления курса.`,
            choices: [{ id: "keep", label: `Оставить лимиты в ${old}`, kind: "primary" }],
          });
        } else {
          const choice = await choiceRequest({
            title: "Лимиты текущего периода",
            message: `Обнаружены бюджеты периода в ${old}. Пересчитать их в ${next} по курсу ${rate}?`,
            choices: [
              { id: "recalc", label: `Пересчитать по курсу ${rate}`, kind: "primary" },
              { id: "keep", label: `Оставить в ${old}` },
            ],
          });
          recalc = choice === "recalc";
          recalcRate = rate;
        }
      }
      await saveFamilySettings({ baseCurrency: next });
      setBaseCurrency(next);
      if (recalc && recalcRate !== null) {
        const n = await recalcCurrentPeriodBudgets(old, next, recalcRate);
        toast(`Базовая валюта: ${next}. Лимиты текущего периода пересчитаны (${n})`, "success", 4500);
      } else {
        toast(`Базовая валюта: ${next}`, "success");
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : "Не удалось сменить валюту", "error", 4500);
    }
  }

  // --- v2.0.0 (T4.1): Безопасность (строго локально) ---

  async function enablePin(): Promise<void> {
    const formatError = validatePinFormat(pin1);
    if (formatError) {
      setPinError(formatError);
      return;
    }
    if (pin1 !== pin2) {
      setPinError("ПИН не совпал — введите оба раза одинаково");
      return;
    }
    // v2.0.1: при СМЕНЕ ПИНа — проверка текущего (кто угодно с разблокированным
    // экраном не должен иметь возможность молча заменить ПИН).
    if (pinEnabled && pinSecret) {
      const ok = await verifyPin(pinCurrent, pinSecret);
      if (!ok) {
        setPinError("Неверный текущий ПИН");
        return;
      }
    }
    try {
      const secret = await createPinSecret(pin1);
      await saveLocalSettings({ pin: secret, pinEnabled: true, pinFailedAttempts: 0, pinLockUntil: null });
      setPinEnabled(true);
      setHasPin(true);
      setPinSecret(secret);
      setPinSetupOpen(false);
      setPin1("");
      setPin2("");
      setPinCurrent("");
      setPinError(null);
      window.dispatchEvent(new Event("kaznachei-lock-changed"));
      haptic();
      toast("Блокировка включена. При утере ПИНа без биометрии сброс — только очисткой данных приложения", "success", 8000);
    } catch (e) {
      setPinError(e instanceof Error ? e.message : "Не удалось установить ПИН");
    }
  }

  async function disablePin(): Promise<void> {
    // v2.0.1: отключение требует текущий ПИН (панель pinDisableOpen) —
    // раньше хватило одного confirm, экран мог остаться разблокированным.
    // v2.1.0 (B16): учитывается персистентная блокировка попыток — при 5+
    // ошибках подряд отключение отклоняется до конца таймаута, неудачная
    // попытка увеличивает счётчик (как на экране блокировки).
    if (!pinSecret) {
      setPinError("Блокировка не включена");
      return;
    }
    const local = await loadLocalSettings(getDb());
    const nowIso = new Date().toISOString();
    if (isPinLocked(local.pinLockUntil ?? null, nowIso)) {
      const left = pinLockSecondsLeft(local.pinLockUntil ?? null, nowIso);
      setPinError(`Слишком много попыток — ввод заблокирован ещё ${left} с`);
      return;
    }
    if (!(await verifyPin(pinCurrent, pinSecret))) {
      const next = pinLockAfterFailure(
        { failedAttempts: local.pinFailedAttempts ?? 0, lockUntil: local.pinLockUntil ?? null },
        nowIso,
      );
      try {
        await saveLocalSettings({ pinFailedAttempts: next.failedAttempts, pinLockUntil: next.lockUntil });
      } catch {
        // счётчик не критичен для целостности
      }
      setPinError(
        next.lockUntil
          ? `Неверный текущий ПИН — ввод заблокирован на ${pinLockSecondsLeft(next.lockUntil, nowIso)} с`
          : "Неверный текущий ПИН",
      );
      return;
    }
    if (!(await confirmRequest({
      title: "Отключить блокировку?",
      message: "ПИН будет удалён, экран блокировки и биометрия перестанут работать.",
      danger: true,
    }))) return;
    await saveLocalSettings({ pin: undefined, pinEnabled: false, biometricEnabled: false, pinFailedAttempts: 0, pinLockUntil: null });
    setPinEnabled(false);
    setHasPin(false);
    setPinSecret(null);
    setBiometricOn(false);
    setPinSetupOpen(false);
    setPinDisableOpen(false);
    setPinCurrent("");
    setPinError(null);
    window.dispatchEvent(new Event("kaznachei-lock-changed"));
    toast("Блокировка отключена", "success");
  }

  async function changeAutoLock(value: string): Promise<void> {
    const seconds = Number(value) as 0 | 60 | 300;
    setAutoLockSec(seconds);
    await saveLocalSettings({ autoLockSeconds: seconds });
    toast("Автоблокировка обновлена", "success");
  }

  async function toggleBiometric(next: boolean): Promise<void> {
    await saveLocalSettings({ biometricEnabled: next });
    setBiometricOn(next);
    window.dispatchEvent(new Event("kaznachei-lock-changed"));
    if (next) toast("Биометрия включена — при входе достаточно отпечатка", "success");
  }

  // --- v2.0.0 (T4.2): Уведомления (строго локальные тумблеры, по умолчанию ВЫКЛ) ---

  async function updateReminderConfig(
    patch: Partial<NonNullable<LocalDeviceSettings["reminderConfig"]>>,
  ): Promise<void> {
    if (!reminderCfg) return;
    const next = { ...reminderCfg, ...patch };
    setReminderCfg(next);
    await saveLocalSettings({ reminderConfig: next });
    const bridge = getBridge();
    const anyOn = next.budgetAlertsEnabled || next.eveningEnabled || next.recurringEnabled;
    if (anyOn) {
      // POST_NOTIFICATIONS (API 33+) — запрашивается при включении ПЕРВОГО тумблера.
      if (bridge && typeof bridge.ensureNotificationsPermission === "function") {
        try {
          bridge.ensureNotificationsPermission();
        } catch {
          // старая обёртка — уведомления не критичны
        }
      }
      scheduleNotificationsPass(); // T4.2/T4.3: сразу синхронизировать ReminderState/WidgetState
    } else {
      // Все тумблеры выключены — нативная сторона отменяет задачи WorkManager.
      try {
        await pushReminderState();
      } catch {
        // не критично
      }
    }
    toast("Настройки уведомлений сохранены", "success");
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
        {/* T3.7.1/T3.7.2: «Скрыть суммы» и тактильный отклик */}
        <label className="mt-3 flex items-center justify-between text-sm text-main">
          <span>
            Скрывать суммы
            <span className="block text-xs text-muted">маскирует все цифры приложения («•••»)</span>
          </span>
          <input
            type="checkbox"
            checked={hideOn}
            onChange={(e) =>
              void (async () => {
                setHideOn(e.target.checked);
                setHideAmounts(e.target.checked);
                await saveLocalSettings({ hideAmounts: e.target.checked });
              })()
            }
            className="h-5 w-5 accent-emerald-600"
          />
        </label>
        <label className="mt-3 flex items-center justify-between text-sm text-main">
          <span>
            Тактильный отклик
            <span className="block text-xs text-muted">вибрация 10 мс при сохранении и удалении</span>
          </span>
          <input
            type="checkbox"
            checked={hapticsOn}
            onChange={(e) =>
              void (async () => {
                setHapticsOn(e.target.checked);
                setHapticsEnabled(e.target.checked);
                await saveLocalSettings({ hapticsEnabled: e.target.checked });
                if (e.target.checked) haptic();
              })()
            }
            className="h-5 w-5 accent-emerald-600"
          />
        </label>
      </section>

      {/* v2.0.0 (T4.1): Безопасность — ПИН, автоблокировка, биометрия (локально, НЕ синхронизируется) */}
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🔒 Безопасность</h2>
        <p className="mb-3 text-xs text-muted">
          Блокировка хранится только на этом устройстве и не синхронизируется. При утере ПИНа
          без биометрии сброс — только очисткой данных приложения.
        </p>
        <label className="flex items-center justify-between text-sm text-main">
          <span>
            Блокировка при входе
            <span className="block text-xs text-muted">ПИН 4–6 цифр при запуске и после автоблокировки</span>
          </span>
          <input
            type="checkbox"
            checked={pinEnabled}
            onChange={(e) => {
              if (e.target.checked) {
                // v2.1.0 (B16): панели установки и отключения взаимоисключающие.
                setPinSetupOpen(true);
                setPinDisableOpen(false);
                setPinError(null);
              } else {
                // v2.0.1: отключение — через панель с обязательным текущим ПИНом.
                setPinDisableOpen(true);
                setPinSetupOpen(false);
                setPinCurrent("");
                setPinError(null);
              }
            }}
            className="h-5 w-5 accent-emerald-600"
          />
        </label>
        {/* v2.0.1: отключение блокировки — только с текущим ПИНом. */}
        {pinDisableOpen && (
          <div className="mt-3 space-y-2 rounded-lg bg-surface-2 p-3">
            <p className="text-xs font-medium text-main">Отключение блокировки</p>
            <input
              type="password"
              className={inputCls}
              value={pinCurrent}
              onChange={(e) => setPinCurrent(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="off"
              placeholder="Текущий ПИН"
            />
            {pinError && <p className="text-xs text-red-500">{pinError}</p>}
            <div className="flex gap-2">
              <button
                onClick={() => void disablePin()}
                className="flex-1 rounded-lg bg-red-600 py-2 text-sm font-semibold text-white active:bg-red-700"
              >
                Отключить блокировку
              </button>
              <button
                onClick={() => {
                  setPinDisableOpen(false);
                  setPinCurrent("");
                  setPinError(null);
                }}
                className="rounded-lg bg-surface-3 px-3 py-2 text-sm font-medium text-muted active:opacity-80"
              >
                Отмена
              </button>
            </div>
          </div>
        )}
        {pinSetupOpen && (
          <div className="mt-3 space-y-2 rounded-lg bg-surface-2 p-3">
            <p className="text-xs font-medium text-main">{pinEnabled ? "Смена ПИНа" : "Задайте новый ПИН"}</p>
            {pinEnabled && (
              <input
                type="password"
                className={inputCls}
                value={pinCurrent}
                onChange={(e) => setPinCurrent(e.target.value.replace(/\D/g, "").slice(0, 6))}
                inputMode="numeric"
                autoComplete="off"
                placeholder="Текущий ПИН"
              />
            )}
            <input
              type="password"
              className={inputCls}
              value={pin1}
              onChange={(e) => setPin1(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="new-password"
              placeholder="Новый ПИН (4–6 цифр)"
            />
            <input
              type="password"
              className={inputCls}
              value={pin2}
              onChange={(e) => setPin2(e.target.value.replace(/\D/g, "").slice(0, 6))}
              inputMode="numeric"
              autoComplete="new-password"
              placeholder="Повторите ПИН"
            />
            {pinError && <p className="text-xs text-red-500">{pinError}</p>}
            <div className="flex gap-2">
              <button
                onClick={() => void enablePin()}
                className="flex-1 rounded-lg bg-emerald-600 py-2 text-sm font-semibold text-white active:bg-emerald-700"
              >
                Сохранить ПИН
              </button>
              <button
                onClick={() => {
                  setPinSetupOpen(false);
                  setPin1("");
                  setPin2("");
                  setPinCurrent("");
                  setPinError(null);
                }}
                className="rounded-lg bg-surface-3 px-3 py-2 text-sm font-medium text-muted active:opacity-80"
              >
                Отмена
              </button>
            </div>
            <p className="text-[10px] text-faint">ПИН хранится как PBKDF2-хэш (соль 16 байт, 100 000 итераций) — восстановить его нельзя.</p>
          </div>
        )}
        {pinEnabled && !pinSetupOpen && (
          <button
            onClick={() => {
              // v2.1.0 (B16): панели установки и отключения взаимоисключающие.
              setPinSetupOpen(true);
              setPinDisableOpen(false);
              setPinCurrent("");
              setPinError(null);
            }}
            className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-xs font-medium text-main active:bg-surface-3"
          >
            Сменить ПИН
          </button>
        )}
        {pinEnabled && (
          <>
            <div className="mt-3">
              <p className="mb-1 text-xs font-medium text-muted">Автоблокировка (после сворачивания)</p>
              <Select
                value={String(autoLockSec)}
                onChange={(v) => void changeAutoLock(v)}
                options={[
                  { value: "0", label: "Сразу" },
                  { value: "60", label: "Через 1 минуту" },
                  { value: "300", label: "Через 5 минут" },
                ]}
              />
            </div>
            <label className="mt-3 flex items-center justify-between text-sm text-main">
              <span>
                Биометрия
                <span className="block text-xs text-muted">
                  {bioAvailable === "available"
                    ? "разблокировка отпечатком / лицом вместо ПИНа"
                    : bioAvailable === "none_enrolled"
                      ? "на устройстве не настроена (Системные настройки → Биометрия)"
                      : bioAvailable === "no_hardware" || bioAvailable === "hw_unavailable"
                        ? "сканер недоступен на этом устройстве"
                        : "требуется обновление APK до v2.0.0"}
                </span>
              </span>
              <input
                type="checkbox"
                checked={biometricOn}
                disabled={bioAvailable !== "available"}
                onChange={(e) => void toggleBiometric(e.target.checked)}
                className="h-5 w-5 accent-emerald-600 disabled:opacity-40"
              />
            </label>
          </>
        )}
      </section>

      {/* v2.0.0 (T4.2): Уведомления — локальные, двухканальные (пороги бюджета
          мгновенно через мост; вечернее/регулярные — нативный WorkManager).
          Все тумблеры по умолчанию ВЫКЛ; в sync_outbox не кладутся. */}
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">🔔 Уведомления</h2>
        <p className="mb-3 text-xs text-muted">
          Действуют только на этом устройстве и не синхронизируются. Пороги бюджета приходят
          сразу при трате; напоминания — по расписанию через систему Android.
        </p>
        {reminderCfg ? (
          <div className="space-y-3">
            <label className="flex items-center justify-between text-sm text-main">
              <span>
                Пороги бюджета 80% / 100%
                <span className="block text-xs text-muted">уведомление при приближении к лимиту и перерасходе</span>
              </span>
              <input
                type="checkbox"
                checked={reminderCfg.budgetAlertsEnabled === true}
                onChange={(e) => void updateReminderConfig({ budgetAlertsEnabled: e.target.checked })}
                className="h-5 w-5 accent-emerald-600"
              />
            </label>
            <label className="flex items-center justify-between text-sm text-main">
              <span>
                Вечернее напоминание
                <span className="block text-xs text-muted">«запишите траты за день», если операций не было</span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <input
                  type="time"
                  value={reminderCfg.eveningTime || "21:00"}
                  onChange={(e) => void updateReminderConfig({ eveningTime: e.target.value })}
                  className="rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-sm tabular-nums text-main"
                />
                <input
                  type="checkbox"
                  checked={reminderCfg.eveningEnabled === true}
                  onChange={(e) => void updateReminderConfig({ eveningEnabled: e.target.checked })}
                  className="h-5 w-5 accent-emerald-600"
                />
              </span>
            </label>
            <label className="flex items-center justify-between text-sm text-main">
              <span>
                Регулярные платежи
                <span className="block text-xs text-muted">напоминание о ближайших автоплатежах (горизонт 30 дней)</span>
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <input
                  type="time"
                  value={reminderCfg.recurringTime || "10:00"}
                  onChange={(e) => void updateReminderConfig({ recurringTime: e.target.value })}
                  className="rounded-lg border border-line-strong bg-surface px-2 py-1.5 text-sm tabular-nums text-main"
                />
                <input
                  type="checkbox"
                  checked={reminderCfg.recurringEnabled === true}
                  onChange={(e) => void updateReminderConfig({ recurringEnabled: e.target.checked })}
                  className="h-5 w-5 accent-emerald-600"
                />
              </span>
            </label>
            <p className="text-[10px] text-faint">
              Разрешение на уведомления Android 13+ запрашивается при включении первого тумблера.
            </p>
          </div>
        ) : (
          <p className="text-xs text-faint">Настройки уведомлений недоступны до инициализации устройства.</p>
        )}
      </section>

      {/* T3.1: «Шаблоны и регулярные» — прежняя вкладка templates.tsx */}
      <section className={sectionCls}>
        <button
          onClick={() => setTemplatesOpen((v) => !v)}
          className="flex w-full items-center justify-between text-left"
        >
          <span>
            <span className="text-base font-semibold text-main">🔄 Шаблоны и регулярные</span>
            <span className="block text-xs text-muted">быстрые операции и автоплатежи (пауза, пропуск, применить)</span>
          </span>
          <span className="text-muted">{templatesOpen ? "▾" : "▸"}</span>
        </button>
        {templatesOpen && (
          <div className="mt-3 border-t border-line pt-3">
            <TemplatesTab />
          </div>
        )}
      </section>

      {/* T3.6: курсы валют — авто ЦБ РФ + ручные (синхронизируемые) */}
      <section className={sectionCls}>
        <h2 className="mb-1 text-base font-semibold text-main">💱 Курсы валют</h2>
        <p className="mb-3 text-xs text-muted">
          Авто-курсы ЦБ РФ — локальный кэш устройства (не синхронизируются). Ручные курсы синхронизируются между устройствами семьи и имеют приоритет до сброса в «Авто».
        </p>
        <button
          onClick={() =>
            void (async () => {
              setRatesUpdating(true);
              try {
                const result = await updateAutoRates();
                if (result.ok) {
                  toast(`Курсы ЦБ РФ обновлены (${result.via === "bridge" ? "через мост" : "сеть"})`, "success");
                  setRates(await listExchangeRates());
                } else {
                  toast(result.error ?? "Курсы недоступны", "error", 4500);
                }
              } finally {
                setRatesUpdating(false);
              }
            })()
          }
          disabled={ratesUpdating}
          className="mb-3 w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-60"
        >
          {ratesUpdating ? "Обновление…" : "Обновить курсы ЦБ РФ"}
        </button>
        <div className="mb-3 space-y-1.5">
          {rates.filter((r) => !r.deletedAt && r.fromCurrency !== r.toCurrency).length === 0 ? (
            <p className="py-2 text-center text-xs text-faint">Курсов нет — обновите авто-курсы или задайте ручной</p>
          ) : (
            rates
              .filter((r) => !r.deletedAt && r.fromCurrency !== r.toCurrency)
              .sort((a, b) => a.id.localeCompare(b.id))
              .map((r) => {
                return (
                  <div key={r.id} className="flex items-center justify-between rounded-lg bg-surface-2 px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <p className="tabular-nums text-main">
                        1 {r.fromCurrency} = <span className="font-semibold">{r.rate}</span> {r.toCurrency}
                      </p>
                      <p className="text-[11px] text-muted">
                        обновлено {new Date(r.updatedAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                          r.source === "manual"
                            ? "bg-amber-100 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300"
                            : "bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300"
                        }`}
                      >
                        {r.source === "manual" ? "ручной" : "авто"}
                      </span>
                      {/* v1.8.1: кнопка «Авто» — только на строке РУЧНОГО курса
                          (id rate:FROM_TO); авто-курсы теперь под отдельным id. */}
                      {r.source === "manual" && (
                        <button
                          onClick={() =>
                            void (async () => {
                              try {
                                await resetRateToAuto(r.fromCurrency, r.toCurrency);
                                toast(`Курс ${r.fromCurrency}/${r.toCurrency} переведён в авто`, "success");
                                setRates(await listExchangeRates());
                              } catch (e) {
                                toast(e instanceof Error ? e.message : "Не удалось сбросить", "error");
                              }
                            })()
                          }
                          className="rounded bg-surface px-2 py-1 text-[11px] font-medium text-main active:bg-surface-2"
                          title="Удалить ручной курс и обновить авто-курсы"
                        >
                          Авто
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
          )}
        </div>
        {/* Ручной курс */}
        <div className="rounded-lg border border-line-strong p-3">
          <p className="mb-2 text-xs font-medium text-main">Задать ручной курс</p>
          <div className="flex items-center gap-2">
            <input value={manualFrom} onChange={(e) => setManualFrom(e.target.value.toUpperCase())} maxLength={3} className="w-16 rounded-lg border border-line-strong bg-surface px-2 py-2 text-center text-sm tabular-nums uppercase text-main focus:border-emerald-500 focus:outline-none" placeholder="USD" />
            <span className="text-muted">→</span>
            <input value={manualTo} onChange={(e) => setManualTo(e.target.value.toUpperCase())} maxLength={3} className="w-16 rounded-lg border border-line-strong bg-surface px-2 py-2 text-center text-sm tabular-nums uppercase text-main focus:border-emerald-500 focus:outline-none" placeholder="RUB" />
            <input value={manualRate} onChange={(e) => setManualRate(e.target.value)} inputMode="decimal" className="min-w-0 flex-1 rounded-lg border border-line-strong bg-surface px-2 py-2 text-sm tabular-nums text-main focus:border-emerald-500 focus:outline-none" placeholder="курс, напр. 92.5" />
          </div>
          <button
            onClick={() =>
              void (async () => {
                const rateNum = Number(manualRate.replace(",", "."));
                if (!Number.isFinite(rateNum) || rateNum <= 0) {
                  toast("Курс должен быть положительным числом", "error");
                  return;
                }
                try {
                  await saveManualRate(manualFrom, manualTo, rateNum);
                  haptic();
                  toast(`Ручной курс ${manualFrom}/${manualTo} сохранён и уходит в синхронизацию`, "success");
                  setManualRate("");
                  setRates(await listExchangeRates());
                } catch (e) {
                  toast(e instanceof Error ? e.message : "Не удалось сохранить курс", "error");
                }
              })()
            }
            className="mt-2 w-full rounded-lg bg-surface-2 py-2 text-sm font-medium text-main active:bg-surface-3"
          >
            Сохранить ручной курс
          </button>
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
                <p className="text-xs text-muted">{fmtMoney(balances.get(a.id) ?? 0, a.currency)}</p>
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
          onChange={(v) => void changeBaseCurrency(v)}
          options={CURRENCIES.map((c) => ({ value: c.code, label: `${c.code} · ${c.symbol}`, hint: c.label }))}
        />
        <p className="mt-2 text-xs text-faint">
          История операций не переписывается: старые операции сохраняют свой курс, отчёты прошлых периодов пересчитываются по текущему курсу (T3.6.3).
        </p>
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
                // v2.1.0 (A9): полный сброс ЛОКАЛЬНОГО контекста, а не только БД.
                const bridge = getBridge();
                if (bridge) {
                  // 1. WorkManager: пустой ReminderState отменяет вечернее и
                  //    регулярные напоминания; пустой WidgetState стирает снимок,
                  //    отменяет WORK_WIDGET и перерисовывает виджет пустым.
                  try {
                    bridge.syncReminderState?.("");
                  } catch {
                    // не критично
                  }
                  try {
                    bridge.updateWidgetData?.("");
                  } catch {
                    // не критично
                  }
                  // 2. FLAG_SECURE и lockGuard сбрасываются — блокировки больше нет.
                  try {
                    bridge.setSecureFlag?.(false);
                  } catch {
                    // не критично
                  }
                  try {
                    bridge.setLockGuard?.(false);
                  } catch {
                    // не критично
                  }
                  // 3. Нативные секреты (EncryptedSharedPreferences): ключ семьи,
                  //    WebDAV-креды, Google-токены.
                  for (const key of [
                    SECRET_FAMILY_KEY,
                    SECRET_WEBDAV_CREDS,
                    SECRET_GDRIVE_REFRESH_TOKEN,
                    SECRET_GDRIVE_ROOT_FOLDER_ID,
                  ]) {
                    try {
                      bridge.secureDelete?.(key);
                    } catch {
                      // не критично
                    }
                  }
                }
                // 4. localStorage-хвосты (метка момента сворачивания для автоблокировки).
                try {
                  localStorage.removeItem("kaznachei-lock-hidden-at");
                } catch {
                  // не критично
                }
                await clearAllData();
                // v2.1.0 (A9): onblocked/onerror обрабатываются в deleteDatabase —
                // другие вкладки не оставляют соединение открытым навсегда.
                await deleteDatabase();
                // v2.1.0 (A9): перезагрузка вместо «перезапустите приложение» —
                // кэши, слушатели и мост гарантированно пересоздаются с пустой БД.
                window.location.reload();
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

export { ConfirmHost };
