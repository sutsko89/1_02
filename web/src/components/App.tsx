"use client";

/**
 * Корневой компонент приложения: инициализация БД и миграции v1→v2, тема,
 * вкладки, FAB быстрого ввода (T1.3), проверка обновлений.
 * T1.4.4: при > 100 накопленных автоплатежей — подтверждение вместо молчаливой
 * заливки.
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ChoiceHost, ConfirmHost, ToastHost, confirmRequest, toast } from "./feedback";
import { OperationsTab } from "./tabs/operations";
import { StatisticsTab } from "./tabs/stats";
import { BudgetsTab } from "./tabs/budgets";
import { TemplatesTab } from "./tabs/templates";
import { SettingsTab } from "./tabs/settings";
import { SyncIndicator, SyncStatusContext } from "./tabs/sync";
import { QuickInputSheet } from "./quick-input";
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
  { key: "operations", label: "Операции", icon: "💰" },
  { key: "stats", label: "Статистика", icon: "📈" },
  { key: "budgets", label: "Бюджеты", icon: "📊" },
  { key: "templates", label: "Шаблоны", icon: "🔄" },
  { key: "settings", label: "Настройки", icon: "⚙️" },
] as const;

type TabKey = (typeof TABS)[number]["key"];

export function App(): ReactNode {
  const [ready, setReady] = useState(false);
  const [recurringCreated, setRecurringCreated] = useState(0);
  const [bannerVisible, setBannerVisible] = useState(false);
  const [snapshotAvailable, setSnapshotAvailable] = useState(false);
  const [tab, setTab] = useState<TabKey>("operations");
  const [quickOpen, setQuickOpen] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const themeRef = useRef<Theme>("system");
  const [migrationBanner, setMigrationBanner] = useState(false);

  useEffect(() => {
    let cancelled = false;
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
        // Этап 2 (T2.3/T2.6): контроллер синка — старт, триггеры, статус для индикатора.
        const controller = createSyncController(db, (st) => setSyncStatus(st));
        setActiveSyncController(controller);
        controller.start();
        // Смена профиля (T2.4) — перечитываем authorId для контекста репозитория.
        window.addEventListener("kaznachei-member-changed", () => {
          void (async () => {
            try {
              const fresh = await loadMember(db);
              setRepoContext({ deviceId: local.deviceId, authorId: fresh.id, baseCurrency: family.baseCurrency });
            } catch {
              // профиль мог быть удалён — контекст прежний
            }
          })();
        });
        themeRef.current = local.theme;
        applyTheme(local.theme);
        const media = window.matchMedia("(prefers-color-scheme: dark)");
        const onMedia = () => {
          if (themeRef.current === "system") applyTheme("system");
        };
        media.addEventListener("change", onMedia);
        window.addEventListener("kaznachei-theme-changed", (() => {
          themeRef.current = themeFromStorage();
        }) as EventListener);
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
    };
  }, []);

  useEffect(() => {
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("SW registration failed:", e));
    }
  }, []);

  const reloadAfterQuickSave = useCallback(() => {
    // Быстрый ввод влияет на ленту/статистику/бюджеты — текущая вкладка
    // перезагружается через свои effect-ы при mount; для ленты — событие.
    window.dispatchEvent(new CustomEvent("kaznachei-data-changed"));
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

  return (
    <SyncStatusContext.Provider value={{ status: syncStatus }}>
      <div className="flex h-dvh flex-col bg-bg">
        <header className="safe-top flex items-center justify-between border-b border-line bg-surface px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-600 text-sm font-bold text-white">
              К
            </div>
            <h1 className="text-lg font-semibold text-main">Казначей</h1>
          </div>
          <SyncIndicator />
        </header>

        {migrationBanner && bannerVisible && snapshotAvailable && (
          <div className="mx-4 mt-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 dark:border-emerald-900 dark:bg-emerald-950/40">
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
          <div className="mx-4 mt-3 flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 dark:border-emerald-900 dark:bg-emerald-950/40">
            <p className="text-xs text-emerald-800 dark:text-emerald-300">
              🔄 По повторяющимся операциям создано записей: {recurringCreated}
            </p>
            <button onClick={() => setBannerVisible(false)} className="ml-2 text-emerald-600 dark:text-emerald-400">
              ✕
            </button>
          </div>
        )}

        <main className="no-scrollbar flex-1 overflow-y-auto pb-24">
          {tab === "operations" && <OperationsTab />}
          {tab === "stats" && <StatisticsTab />}
          {tab === "budgets" && <BudgetsTab />}
          {tab === "templates" && <TemplatesTab />}
          {tab === "settings" && <SettingsTab />}
        </main>

        {/* FAB быстрого ввода (T1.3): ввод траты за 2 тапа.
            v1.7.2 (живое тестирование): на вкладке «Настройки» FAB скрыт —
            перекрывал текст «Дата зарплаты» внизу страницы. */}
        {tab !== "settings" && (
          <button
            onClick={() => setQuickOpen(true)}
            className="fixed bottom-24 z-20 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-600 text-3xl font-light text-white shadow-lg active:bg-emerald-700"
            style={{ left: "50%", transform: "translateX(-50%)" }}
            aria-label="Быстрый ввод операции"
          >
            +
          </button>
        )}

        <nav className="safe-bottom fixed inset-x-0 bottom-0 z-10 flex border-t border-line bg-surface">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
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
      <QuickInputSheet open={quickOpen} onClose={() => setQuickOpen(false)} onSaved={reloadAfterQuickSave} />
      <ConfirmHost />
      <ChoiceHost />
      <ToastHost />
      <span className="hidden">{APP_VERSION}</span>
    </SyncStatusContext.Provider>
  );
}
