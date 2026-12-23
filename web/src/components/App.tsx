"use client";

/**
 * Корневой компонент приложения: инициализация БД и миграции v1→v2, тема,
 * навигация (v1.8.0, T3.1): 4 вкладки внизу («Обзор» | «Операции» |
 * «Аналитика» | «Бюджеты») + иконка «Настройки» в шапке рядом с компактным
 * SyncIndicator. FAB «+» — на 4 основных вкладках (на «Настройках» скрыт,
 * v1.7.2). T3.7: системный «Назад» — шторки/диалоги → возврат на «Обзор» →
 * выход; слева sidebar на >= 1024px; тактильный отклик и «Скрыть суммы» —
 * через preferences.ts. Drill-down из «Аналитики» в «Операции» (T3.3.2).
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ChoiceHost, ConfirmHost, ToastHost, confirmRequest, toast } from "./feedback";
import { OperationsTab, type OperationsPreset } from "./tabs/operations";
import { AnalyticsTab, type AnalyticsDrillFilter } from "./tabs/stats";
import { BudgetsTab } from "./tabs/budgets";
import { OverviewTab } from "./tabs/overview";
import { SettingsTab } from "./tabs/settings";
import { SyncIndicator, SyncStatusContext } from "./tabs/sync";
import { QuickInputSheet } from "./quick-input";
import { LockScreen } from "./lock-screen";
import { consumeTopHistoryEntry } from "@/domain/back-close";
import { getBridge } from "@/domain/bridge";
import {
  LOCK_HIDDEN_AT_KEY,
  shouldLockOnVisible,
  type PinSecret,
} from "@/domain/pin";
import { setHapticsEnabled, setHideAmounts, haptic } from "@/domain/preferences";
import {
  ensureMigrated,
  loadFamilySettings,
  loadLocalSettings,
  loadMember,
  openDb,
} from "@/db/db";
import { applyDueRecurring, collectDueRecurring, setDb, setRepoContext } from "@/db/repo";
import { SyncStatus, createSyncController, setActiveSyncController } from "@/domain/sync/controller";
import { localTodayIso, todayIso } from "@/domain/format";
import { APP_VERSION } from "@/domain/updates";
import { applyTheme, themeFromStorage, type Theme } from "@/domain/theme";

const TABS = [
  { key: "overview", label: "Обзор", icon: "🏠" },
  { key: "operations", label: "Операции", icon: "💰" },
  { key: "analytics", label: "Аналитика", icon: "📈" },
  { key: "budgets", label: "Бюджеты", icon: "📊" },
] as const;

type TabKey = (typeof TABS)[number]["key"] | "settings";

/** Сколько записей истории «вкладка» занесено (v1.8.0 — максимум одна). */
let tabHistoryEntry = false;
let tabHistorySeq = 0;

export function App(): ReactNode {
  const [ready, setReady] = useState(false);
  const [recurringCreated, setRecurringCreated] = useState(0);
  const [bannerVisible, setBannerVisible] = useState(false);
  const [snapshotAvailable, setSnapshotAvailable] = useState(false);
  const [tab, setTab] = useState<TabKey>("overview");
  const [quickOpen, setQuickOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [hideAmounts, setHideAmountsState] = useState(false);
  const [opsPreset, setOpsPreset] = useState<OperationsPreset | null>(null);
  const themeRef = useRef<Theme>("system");
  const [migrationBanner, setMigrationBanner] = useState(false);
  // v2.0.0 (B0.2, keep-alive вкладок): посещённые вкладки остаются смонтированными
  // и скрываются через className "hidden" — переключение становится мгновенным,
  // без повторного монтирования и прохода по БД. Первый маунт — ленивый.
  const visitedTabsRef = useRef<Set<TabKey>>(new Set(["overview"]));
  // v2.0.0 (B0.2): программный back() при возврате на «Обзор» — не ждать
  // асинхронный popstate (при быстрых тапах он «догонял» другую вкладку
  // и сбрасывал её на «Обзор», вызывая фризы WebView).
  const expectedPopRef = useRef(false);
  const tabRef = useRef<TabKey>(tab);
  tabRef.current = tab;
  // v2.0.0 (T4.1): экран блокировки (ПИН/биометрия) — строго локальная защита.
  const [locked, setLocked] = useState(false);
  // v2.0.0 (T4.3): deep link kaznachei://add?type=... — быстрый ввод нужного типа.
  const [quickType, setQuickType] = useState<"expense" | "income" | "transfer">("expense");
  const [lockConfig, setLockConfig] = useState<{
    pin: PinSecret | null;
    biometricEnabled: boolean;
    lockUntil: string | null;
    failedAttempts: number;
  } | null>(null);

  /** Быстрый ввод из deep link (виджет/шорткат/уведомление, T4.3). */
  const openQuick = useCallback((type: "expense" | "income" | "transfer") => {
    haptic();
    setQuickType(type);
    setQuickOpen(true);
  }, []);

  /** Разблокировка: сброс счётчика уже сделан на экране ПИНа; затем — pending deep link. */
  const unlockApp = useCallback(() => {
    setLocked(false);
    try {
      const bridge = getBridge();
      if (bridge && typeof bridge.consumePendingDeepLink === "function") {
        const pending = bridge.consumePendingDeepLink();
        if (pending === "expense" || pending === "income" || pending === "transfer") {
          setTimeout(() => openQuick(pending), 150);
        }
      }
    } catch {
      // мост отсутствует — deep link недоступен
    }
  }, [openQuick]);

  const lockedRef = useRef(false);
  useEffect(() => {
    lockedRef.current = locked;
  }, [locked]);

  // T4.3: deep link доставляется нативно событием kaznachei-deeplink
  // (onCreate/onNewIntent). Пока экран ПИНа активен — игнорируем: pending
  // останется в мосте и откроется после разблокировки.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onDeeplink = (e: Event) => {
      const detail = (e as CustomEvent<{ type?: string }>).detail;
      const type = detail?.type;
      if (type !== "expense" && type !== "income" && type !== "transfer") return;
      if (lockedRef.current) return;
      const bridge = getBridge();
      if (bridge && typeof bridge.consumePendingDeepLink === "function") {
        try {
          bridge.consumePendingDeepLink();
        } catch {
          // не критично
        }
      }
      openQuick(type);
    };
    window.addEventListener("kaznachei-deeplink", onDeeplink);
    return () => window.removeEventListener("kaznachei-deeplink", onDeeplink);
  }, [openQuick]);

  // T4.1: FLAG_SECURE — запрет скриншотов/превью при включённой блокировке;
  // восстановление на старте до показа контента (нативно читает pref).
  const applySecureFlag = useCallback((enabled: boolean) => {
    const bridge = getBridge();
    if (bridge && typeof bridge.setSecureFlag === "function") {
      try {
        bridge.setSecureFlag(enabled);
      } catch {
        // не критично — защита экрана может отсутствовать
      }
    }
  }, []);

  // v2.0.0 (T4.1): перечитать конфиг блокировки из IndexedDB (visibilitychange,
  // «kaznachei-lock-changed»). Возвращает актуальный local (или null).
  const applyLockConfig = useCallback(async (): Promise<{ pinEnabled: boolean; pin: PinSecret | null; autoLockSeconds: number } | null> => {
    try {
      const { loadLocalSettings } = await import("@/db/db");
      const local = await loadLocalSettings(globalThis.__kaznacheiDb!);
      setLockConfig({
        pin: local.pin ?? null,
        biometricEnabled: local.biometricEnabled === true,
        lockUntil: local.pinLockUntil ?? null,
        failedAttempts: local.pinFailedAttempts ?? 0,
      });
      applySecureFlag(local.pinEnabled === true && !!local.pin);
      if (!local.pinEnabled || !local.pin) setLocked(false);
      return { pinEnabled: local.pinEnabled === true, pin: local.pin ?? null, autoLockSeconds: local.autoLockSeconds ?? 0 };
    } catch {
      return null;
    }
  }, [applySecureFlag]);

  // T4.1: пока экран блокировки показан — системный «Назад» уводит
  // приложение в фон (нативный lockGuard), а не в WebView.
  useEffect(() => {
    const bridge = getBridge();
    if (!bridge || typeof bridge.setLockGuard !== "function") return;
    try {
      bridge.setLockGuard(locked);
    } catch {
      // старая обёртка — пропускаем
    }
  }, [locked]);

  useEffect(() => {
    let cancelled = false;
    let lockedOnStart = false; // v2.0.0 (T4.3): cold-start deep link при блокировке
    // v2.1.0 (B17): ресурсы, подлежащие очистке в cleanup, объявлены в области
    // эффекта (раньше слушатели регистрировались без возможности снять их).
    let syncController: ReturnType<typeof createSyncController> | null = null;
    let media: MediaQueryList | null = null;
    let onMedia: () => void = () => {};
    let onMemberChanged: () => void = () => {};
    let onThemeChanged: () => void = () => {};
    void (async () => {
      try {
        const db = await openDb();
        setDb(db);
        const migration = await ensureMigrated(db, {
          platform: /Android/i.test(navigator.userAgent) ? "android" : "web",
        });
        const [member, local, family] = await Promise.all([
          loadMember(db),
          loadLocalSettings(db),
          loadFamilySettings(db),
        ]);
        setRepoContext({ deviceId: local.deviceId, authorId: member.id, baseCurrency: family.baseCurrency });
        // T3.7: рантайм-зеркала настроек отображения.
        setHapticsEnabled(local.hapticsEnabled !== false);
        setHideAmounts(local.hideAmounts);
        setHideAmountsState(local.hideAmounts);
        // v2.0.0 (T4.1): конфиг блокировки для LockScreen (IndexedDB).
        setLockConfig({
          pin: local.pin ?? null,
          biometricEnabled: local.biometricEnabled === true,
          lockUntil: local.pinLockUntil ?? null,
          failedAttempts: local.pinFailedAttempts ?? 0,
        });
        applySecureFlag(local.pinEnabled === true && !!local.pin);
        // B3 (v2.0.1): холодный старт при включённом ПИНе — ВСЕГДА на экран
        // блокировки. Раньше решение принимал shouldLockOnVisible по
        // LOCK_HIDDEN_AT_KEY (момент скрытия в localStorage): после
        // перезагрузки / force-stop / убийства WebView до «hidden» ключа
        // не существовало, shouldLockOnVisible возвращал false — приложение
        // открывалось без ПИНа. shouldLockOnVisible остаётся только для
        // visibilitychange (возврат на передний план).
        if (local.pinEnabled && local.pin) {
          setLocked(true);
          lockedOnStart = true;
        }
        // LOCK_HIDDEN_AT_KEY — одноразовый маркер прошлого «hidden»; чистим.
        try {
          if (window.localStorage.getItem(LOCK_HIDDEN_AT_KEY) !== null) {
            window.localStorage.removeItem(LOCK_HIDDEN_AT_KEY);
          }
        } catch {
          // localStorage недоступен — автоблокировка работает в рамках сессии
        }
        // Этап 2 (T2.3/T2.6): контроллер синка — старт, триггеры, статус для индикатора.
        syncController = createSyncController(db, (st) => setSyncStatus(st));
        setActiveSyncController(syncController);
        syncController.start();
        // Смена профиля (T2.4) — перечитываем authorId для контекста репозитория.
        // v2.1.0 (B17): baseCurrency перечитывается из FamilySettings — смена
        // базовой валюты в настройках больше не требует перезапуска приложения.
        onMemberChanged = () => {
          void (async () => {
            try {
              const fresh = await loadMember(db);
              const familyNow = await loadFamilySettings(db);
              setRepoContext({ deviceId: local.deviceId, authorId: fresh.id, baseCurrency: familyNow.baseCurrency });
            } catch {
              // профиль мог быть удалён — контекст прежний
            }
          })();
        };
        window.addEventListener("kaznachei-member-changed", onMemberChanged);
        themeRef.current = local.theme;
        applyTheme(local.theme);
        media = window.matchMedia("(prefers-color-scheme: dark)");
        onMedia = () => {
          if (themeRef.current === "system") applyTheme("system");
        };
        media.addEventListener("change", onMedia);
        onThemeChanged = () => {
          themeRef.current = themeFromStorage();
        };
        window.addEventListener("kaznachei-theme-changed", onThemeChanged as EventListener);
        // T1.4: пропущенные даты автоплатежей; > 100 — подтверждение.
        let created = 0;
        try {
          const due = await collectDueRecurring(todayIso());
          const total = due.reduce((acc, d) => acc + d.dates.length, 0);
          if (total > 0) {
            if (total > 100) {
              const ok = await confirmRequest({
                title: "Много пропущенных автоплатежей",
                message: `Накоплено ${total} пропущенных срабатываний повторяющихся операций. Создать их все?`,
                confirmLabel: "Создать",
              });
              if (ok) created = await applyDueRecurring(due);
            } else {
              created = await applyDueRecurring(due);
            }
          }
        } catch (e) {
          console.warn("recurring processing failed:", e);
        }
        if (cancelled) return;
        // v2.0.0 (T4.2/T4.3): после старта — пороги бюджета, ReminderState,
        // WidgetState (строго локальные снимки на нативную сторону).
        try {
          const { runNotificationsPass } = await import("@/domain/notifications");
          void runNotificationsPass();
        } catch {
          // не критично
        }
        // v2.0.0 (T4.3): холодный старт из шортката/виджета — pending deep link.
        // При автоблокировке НЕ потребляем: ссылка откроется после разблокировки.
        if (!lockedOnStart) {
          try {
            const bridge = getBridge();
            if (bridge && typeof bridge.consumePendingDeepLink === "function") {
              const pending = bridge.consumePendingDeepLink();
              if (pending === "expense" || pending === "income" || pending === "transfer") {
                setTimeout(() => openQuick(pending), 400);
              }
            }
          } catch {
            // не критично
          }
        }
        setRecurringCreated(created);
        setSnapshotAvailable(migration.snapshotAvailable);
        setMigrationBanner(migration.migrated);
        setBannerVisible(migration.migrated);
        setReady(true);
      } catch (e) {
        console.error("App init error:", e);
        if (!cancelled) setReady(true);
      }
    })();
    return () => {
      cancelled = true;
      // v2.1.0 (B17): cleanup эффекта — снимаются слушатели (раньше жили вечно,
      // дубль при повторном монтировании) и останавливается контроллер синка.
      window.removeEventListener("kaznachei-member-changed", onMemberChanged);
      window.removeEventListener("kaznachei-theme-changed", onThemeChanged as EventListener);
      media?.removeEventListener("change", onMedia);
      try {
        syncController?.dispose();
      } catch {
        // контроллер мог не стартовать
      }
      setActiveSyncController(null);
    };
    // applySecureFlag стабилен (useCallback []); монтирование — один раз.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // v2.1.0 (B17): Service Worker не регистрируется внутри Android WebView —
    // там контент подается нативно из assets, SW лишь кэшировал устаревшие
    // версии и мешал обновлениям.
    if (getBridge()) return;
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("SW registration failed:", e));
    }
  }, []);

  // v2.0.0 (T4.1): автоблокировка по visibilitychange («Сразу»/«1 мин»/«5 мин»).
  useEffect(() => {
    if (!ready || typeof document === "undefined") return;
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        try {
          window.localStorage.setItem(LOCK_HIDDEN_AT_KEY, String(Date.now()));
        } catch {
          // без localStorage автоблокировка считается только в рамках сессии
        }
        return;
      }
      let hiddenAt: number | null = null;
      try {
        const raw = window.localStorage.getItem(LOCK_HIDDEN_AT_KEY);
        hiddenAt = raw === null ? null : Number(raw);
        window.localStorage.removeItem(LOCK_HIDDEN_AT_KEY);
      } catch {
        hiddenAt = null;
      }
      void (async () => {
        const cfg = await applyLockConfig();
        if (cfg && cfg.pinEnabled && cfg.pin && shouldLockOnVisible(hiddenAt, cfg.autoLockSeconds, Date.now())) {
          setLocked(true);
        }
      })();
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [ready, applyLockConfig]);

  // v2.0.0 (T4.1): настройки «Безопасности» сообщают об изменении конфига.
  useEffect(() => {
    const onLockChanged = () => {
      void applyLockConfig();
    };
    window.addEventListener("kaznachei-lock-changed", onLockChanged);
    return () => window.removeEventListener("kaznachei-lock-changed", onLockChanged);
  }, [applyLockConfig]);

  // T3.7.3: системный «Назад» — шторки/диалоги (back-close) → вкладка →
  // «Обзор» → выход. Для не-«Обзор» вкладок держим ОДНУ history-запись;
  // popstate на базовой записи возвращает на «Обзор».
  useEffect(() => {
    if (!ready || typeof window === "undefined") return;
    if (tab !== "overview" && !tabHistoryEntry) {
      tabHistoryEntry = true;
      window.history.pushState({ kaznacheiTab: `kaznacheiTab:${++tabHistorySeq}` }, "");
    }
    const onPop = (e: PopStateEvent) => {
      const st = e.state as { kaznacheiTab?: string; kaznacheiSheet?: string } | null;
      // Сработает только при возврате на БАЗОВУЮ запись (без наших токенов):
      // возврат с записи шторки обрабатывает back-close, с записи вкладки —
      // здесь (шторки уже закрыты).
      if (!st?.kaznacheiTab && !st?.kaznacheiSheet) {
        tabHistoryEntry = false;
        if (expectedPopRef.current) {
          // Программный back() от switchTab("overview"): вкладка уже выставлена
          // синхронно — popstate только сбрасывает запись. Самолечение стека:
          // если пользователь успел уйти на другую вкладку, пока back() летел,
          // восстанавливаем свою history-запись (системный «Назад» работает).
          expectedPopRef.current = false;
          if (tabRef.current !== "overview") {
            tabHistoryEntry = true;
            window.history.pushState({ kaznacheiTab: `kaznacheiTab:${++tabHistorySeq}` }, "");
          }
          return;
        }
        setTab((prev) => (prev === "overview" ? prev : "overview"));
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [ready, tab]);

  /**
   * Переход по вкладкам (v2.0.0, B0.2): setTab СИНХРОННО; свою history-запись
   * съедаем программно с expectedPopRef — асинхронный popstate не управляет
   * вкладкой. Быстрые тапы между вкладками не фризят WebView.
   */
  const switchTab = useCallback((next: TabKey) => {
    if (next === tab) return;
    visitedTabsRef.current.add(next);
    if (next === "overview" && tabHistoryEntry) {
      expectedPopRef.current = true;
      tabHistoryEntry = false;
      consumeTopHistoryEntry();
    }
    setTab(next);
  }, [tab]);

  /** Drill-down из «Аналитики» (T3.3.2): «Операции» с предфильтрами. */
  const drillToOperations = useCallback((filter: AnalyticsDrillFilter) => {
    setOpsPreset({ ...filter, nonce: filter.nonce || Date.now() });
    switchTab("operations");
  }, [switchTab]);

  /** «Скрыть суммы» (T3.1.1): LocalDeviceSettings + рантайм-зеркало. */
  const toggleHideAmounts = useCallback(() => {
    void (async () => {
      const next = !hideAmounts;
      setHideAmountsState(next);
      setHideAmounts(next);
      try {
        const { saveLocalSettings } = await import("@/db/repo");
        await saveLocalSettings({ hideAmounts: next });
        // v2.0.0 (T4.2/T4.3): hideAmounts влияет на тексты пушей и виджета.
        const { scheduleNotificationsPass } = await import("@/domain/notifications");
        scheduleNotificationsPass();
      } catch {
        // настройка не критична для данных
      }
      haptic();
    })();
  }, [hideAmounts]);

  /**
   * v2.1.0 (B17): явный dispatch «kaznachei-data-changed» после быстрого ввода
   * убран — saveTransaction уже уведомляет слушатели (putWithOutbox →
   * notifyDataChanged), а дублированное событие гоняло лишний цикл синка.
   */
  const reloadAfterQuickSave = useCallback(() => {
    // no-op: событие приходит из слоя записи (db.ts notifyDataChanged).
  }, []);

  useEffect(() => {
    if (!ready) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const { checkForUpdates, startUpdate } = await import("@/domain/updates");
          const info = await checkForUpdates();
          if (info.status !== "update-available" || !info.latest) return;
          toast(`Доступна новая версия v${info.latest} — нажмите, чтобы обновить`, "info", 10000, () => {
            void (async () => {
              const error = await startUpdate(info);
              if (error === null) return;
              if (error === "ok") toast("Скачивание началось. Установщик откроется автоматически", "success", 4500);
              else toast(error || "Не удалось начать скачивание", "error", 4000);
            })();
          });
        } catch {
          // тихо: проверка обновлений не критична
        }
      })();
    }, 2500);
    return () => clearTimeout(timer);
  }, [ready]);

  if (!ready) {
    return (
      <div className="flex h-dvh items-center justify-center bg-bg">
        <div className="text-center">
          <div className="mx-auto mb-3 h-10 w-10 animate-spin rounded-full border-4 border-surface-2 border-t-emerald-600" />
          <p className="text-sm text-muted">Казначей загружается…</p>
        </div>
      </div>
    );
  }

  // v2.0.0 (T4.1): экран блокировки ПОЛНОСТЬЮ заменяет интерфейс — обойти
  // нельзя, пока не введён ПИН или не пройдена биометрия.
  if (locked && lockConfig?.pin) {
    return (
      <>
        <LockScreen
          pin={lockConfig.pin}
          biometricEnabled={lockConfig.biometricEnabled}
          initialLockUntil={lockConfig.lockUntil}
          initialFailedAttempts={lockConfig.failedAttempts}
          onUnlock={unlockApp}
        />
        <ToastHost />
      </>
    );
  }

  const showFAB = tab !== "settings";

  return (
    <SyncStatusContext.Provider value={{ status: syncStatus }}>
      {/* Desktop sidebar >= 1024px (T3.7.5) */}
      <aside className="safe-top fixed inset-y-0 left-0 z-30 hidden w-56 flex-col border-r border-line bg-surface lg:flex">
        <div className="flex items-center gap-2 px-4 py-4">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-sm font-bold text-white">К</div>
          <h1 className="text-lg font-semibold text-main">Казначей</h1>
        </div>
        <nav className="flex-1 space-y-1 px-2">
          {[...TABS, { key: "settings" as const, label: "Настройки", icon: "⚙️" }].map((t) => (
            <button
              key={t.key}
              onClick={() => switchTab(t.key as TabKey)}
              className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition ${
                tab === t.key ? "bg-emerald-600 text-white" : "text-muted active:bg-surface-2"
              }`}
            >
              <span className="text-lg leading-none">{t.icon}</span>
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
        <p className="px-4 pb-4 text-[10px] text-faint">{APP_VERSION}</p>
      </aside>

      <div className="flex h-dvh flex-col bg-bg lg:ml-56">
        <header className="safe-top flex items-center justify-between gap-2 border-b border-line bg-surface px-4 py-3 lg:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-600 text-sm font-bold text-white lg:hidden">
              К
            </div>
            {/* На 360px слово скрыто — SyncIndicator + ⚙️ гарантированно не обрезаются (v1.7.2 + T3.1) */}
            <h1 className="hidden text-lg font-semibold text-main sm:block">Казначей</h1>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <SyncIndicator />
            <button
              onClick={() => switchTab("settings")}
              className="flex h-9 w-9 items-center justify-center rounded-full text-lg active:bg-surface-2"
              aria-label="Настройки"
              title="Настройки"
            >
              ⚙️
            </button>
          </div>
        </header>

        {migrationBanner && bannerVisible && snapshotAvailable && (
          <div className="mx-4 mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 dark:border-emerald-900 dark:bg-emerald-950/40 lg:mx-6">
            <p className="text-xs text-emerald-800 dark:text-emerald-300">
              🔄 Схема данных обновлена до v2. Скачайте снимок старых данных (v1) на всякий случай.
            </p>
            <div className="mt-2 flex items-center gap-2">
              <button
                onClick={() =>
                  void (async () => {
                    const { buildSnapshotJson } = await import("@/db/db");
                    const { saveOrDownload } = await import("@/domain/bridge");
                    const json = await buildSnapshotJson(globalThis.__kaznacheiDb!);
                    const date = localTodayIso(); // v1.6.0: локальная дата в имени файла
                    const mode = saveOrDownload(`kaznachei_v1_snapshot_${date}.json`, json, "application/json");
                    if (mode === "bridge") toast("Снимок v1 сохранён в Downloads", "success");
                  })()
                }
                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white active:bg-emerald-700"
              >
                Скачать снимок v1 (JSON)
              </button>
              <button onClick={() => setBannerVisible(false)} className="ml-2 text-emerald-600 dark:text-emerald-400">
                ✕
              </button>
            </div>
          </div>
        )}

        {bannerVisible && recurringCreated > 0 && !migrationBanner && (
          <div className="mx-4 mt-3 flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 dark:border-emerald-900 dark:bg-emerald-950/40 lg:mx-6">
            <p className="text-xs text-emerald-800 dark:text-emerald-300">
              🔄 По повторяющимся операциям создано записей: {recurringCreated}
            </p>
            <button onClick={() => setBannerVisible(false)} className="ml-2 text-emerald-600 dark:text-emerald-400">
              ✕
            </button>
          </div>
        )}

        {/* v2.0.0 (B0.2, keep-alive): посещённые вкладки смонтированы постоянно
            (скрытые — display:none). Скрытая вкладка не перезагружается по
            kaznachei-data-changed (useTabDataReload ставит dirtyRef).
            v2.1.0 (B17): нижний отступ pb-40 — контент не скрывается под FAB
            (FAB занимает 96..152 px от низа вместе с нижней навигацией). */}
        <main className="no-scrollbar flex-1 overflow-y-auto pb-40 lg:pb-6">
          {(
            [
              ["overview", <OverviewTab key="overview" hideAmounts={hideAmounts} onToggleHideAmounts={toggleHideAmounts} onNavigate={() => switchTab("operations")} active={tab === "overview"} />],
              ["operations", <OperationsTab key="operations" preset={opsPreset} hideAmounts={hideAmounts} active={tab === "operations"} />],
              ["analytics", <AnalyticsTab key="analytics" onDrill={drillToOperations} active={tab === "analytics"} />],
              ["budgets", <BudgetsTab key="budgets" active={tab === "budgets"} />],
              ["settings", <SettingsTab key="settings" />],
            ] as Array<[TabKey, ReactNode]>
          )
            .filter(([key]) => visitedTabsRef.current.has(key))
            .map(([key, node]) => (
              <div key={key} className={tab === key ? "block" : "hidden"}>
                {node}
              </div>
            ))}
        </main>

        {/* FAB быстрого ввода (T1.3): ввод траты за 2 тапа. На «Настройках» скрыт
            (v1.7.2); на ПК — справа внизу контента. */}
        {showFAB && (
          <button
            onClick={() => {
              haptic();
              // v2.1.0 (B17): FAB всегда открывает РАСХОД — quickType сбрасывается,
              // иначе после deep link «доход» кнопка «+» продолжала открывать доход.
              setQuickType("expense");
              setQuickOpen(true);
            }}
            className="fixed bottom-24 left-1/2 z-20 flex h-14 w-14 -translate-x-1/2 items-center justify-center rounded-full bg-emerald-600 text-3xl font-light text-white shadow-lg transition active:bg-emerald-700 lg:bottom-8 lg:left-auto lg:right-8 lg:translate-x-0"
            aria-label="Быстрый ввод операции"
          >
            +
          </button>
        )}

        <nav className="safe-bottom fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-surface lg:hidden">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => switchTab(t.key)}
              className={`flex flex-1 flex-col items-center gap-1 py-2.5 text-[11px] font-medium transition ${
                tab === t.key ? "text-emerald-600" : "text-muted"
              }`}
            >
              <span className="text-xl leading-none">{t.icon}</span>
              <span>{t.label}</span>
            </button>
          ))}
        </nav>
      </div>
      <QuickInputSheet key={quickType} open={quickOpen} onClose={() => setQuickOpen(false)} onSaved={reloadAfterQuickSave} defaultType={quickType} />
      <ConfirmHost />
      <ChoiceHost />
      <ToastHost />
      <span className="hidden lg:hidden">{APP_VERSION}</span>
    </SyncStatusContext.Provider>
  );
}
