/**
 * Мост в Android-обёртку (KaznacheiBridge). Имена методов совпадают с
 * @JavascriptInterface в android/ (T0.3/T0.4).
 */

export interface KaznacheiBridge {
  /** Запуск скачивания обновления с проверкой SHA-256 (T0.3). Возвращает "ok" или текст ошибки. */
  installUpdate(url: string, version: string, expectedSha256: string): string;
  /**
   * Нативный GET текстового файла (v1.5.1): checksums.txt релиза. Нужен,
   * потому что window.fetch из WebView падает по CORS — github.com редиректит
   * на release-assets.githubusercontent.com без Access-Control-Allow-Origin.
   * Возвращает текст файла или null. Домен ограничен allowlist в нативном коде.
   */
  fetchText?(url: string): string | null;
  /** Сохранение файла в Downloads (T0.4.5): санитизация имени, лимит 50 МБ. */
  saveFile(filename: string, contentBase64: string, mimeType: string): void;
  /** Текущая версия нативной обёртки (versionName). */
  getAppVersion?(): string;
  /** Синхронизация фона root-контейнера с web-темой (v1.5.0, фикс insets). */
  setContainerBackground?(color: string): void;
  // --- v1.6.0 (T2.1/T2.2) ---

  /**
   * Нативный WebDAV-запрос к Яндекс.Диску (CORS неприменим к нативному коду).
   * path — относительный путь от корня Диска; bodyB64 — base64 тела (PUT).
   * Allowlist строго https://webdav.yandex.ru/ (отдельный от обновлений);
   * Authorization нативная сторона берёт сама из EncryptedSharedPreferences.
   * Возвращает JSON {status, bodyBase64?, error?} или null на старой обёртке.
   */
  webdavRequest?(method: string, path: string, bodyB64?: string): string | null;
  /** Секрет из EncryptedSharedPreferences (ключ семьи, пароль приложения). */
  secureGet?(key: string): string | null;
  /** Запись секрета: "ok" или текст ошибки. */
  securePut?(key: string, value: string): string | null;
  /** Удаление секрета: "ok" или текст ошибки. */
  secureDelete?(key: string): string | null;

  // --- v1.7.0: Google Диск (основной транспорт) ---

  /**
   * Нативный запрос к Google Диску (Drive REST v3) — виртуальные WebDAV-методы.
   * Авторизация нативная: refresh_token из EncryptedSharedPreferences →
   * access-токен в памяти; JS токен не видит. Возвращает JSON
   * {status, bodyBase64?, date?, error?, revoked?} или null на старой обёртке.
   */
  gdriveRequest?(method: string, path: string, bodyB64?: string): string | null;
  /**
   * Первое подключение: гарантирует папку Kaznachei/<familyId> и возвращает
   * JSON {status: 200, rootFolderId} — сохраняется в sync:gdrive_root_folder_id.
   */
  gdriveResolve?(path: string): string | null;
  /** OAuth-вход Google (Chrome Custom Tab + PKCE + loopback 127.0.0.1): "ok" или текст ошибки. */
  gdriveAuthStart?(): string | null;
  /** Опрос результата входа: {"state":"pending"|"ok","refreshToken"?|"error"}. */
  gdriveAuthPoll?(): string | null;
  /** Отмена ожидания входа: "ok". */
  gdriveAuthCancel?(): string | null;

  // --- v2.0.0 (T4.1): блокировка, биометрия, флаг защищённого экрана ---

  /**
   * Доступность биометрии: "available" | "none_enrolled" | "no_hardware" |
   * "hw_unavailable" | "unsupported" | "error". null — старая обёртка.
   */
  isBiometricAvailable?(): string | null;
  /** Запуск BiometricPrompt (разблокировка приложения): "ok" или текст ошибки. */
  promptBiometric?(): string | null;
  /** Опрос результата: {"state":"pending"|"ok"|"failed"|"error","error"?}. */
  biometricPoll?(): string | null;
  /**
   * FLAG_SECURE (запрет скриншотов и превью в списке задач). Значение
   * дублируется в native prefs и восстанавливается при следующем старте
   * ДО показа контента: "ok".
   */
  setSecureFlag?(enabled: boolean): string | null;
  /**
   * Экран блокировки активен: системный «Назад» уводит приложение в фон
   * (moveTaskToBack), а не в WebView и не закрывает активность: "ok".
   */
  setLockGuard?(enabled: boolean): string | null;

  // --- v2.0.0 (T4.2): локальные уведомления ---

  /**
   * Локальное уведомление сразу (пороги бюджета 80%/100%). deepLink —
   * optional deep link "add" (kaznachei://add?type=...). Возвращает "ok"
   * или текст ошибки (нет разрешения POST_NOTIFICATIONS и т.п.).
   */
  showLocalNotification?(title: string, body: string, deepLink?: string): string | null;
  /** Запрос разрешения POST_NOTIFICATIONS (API 33+): "granted" | "denied" | "unavailable". */
  ensureNotificationsPermission?(): string | null;
  /**
   * Снимок ReminderState для нативных задач WorkManager (вечернее
   * напоминание, регулярные платежи): JSON ReminderStateJson. Отмена задач —
   * при выключенных тумблерах: "ok".
   */
  syncReminderState?(json: string): string | null;

  // --- v2.0.0 (T4.3): виджет и deep links ---

  /**
   * Снимок WidgetState для Android-виджета (4×1/2×2) + суточного
   * пересчёта WorkManager: JSON WidgetStateJson. "ok".
   */
  updateWidgetData?(json: string): string | null;
  /**
   * Невыданный deep link kaznachei://add?type=... ("expense"|"income"|
   * "transfer") или "" (нет). Читающий — «потребляет» ссылку.
   */
  consumePendingDeepLink?(): string | null;
}

declare global {
  interface Window {
    KaznacheiBridge?: KaznacheiBridge;
  }
}

export function getBridge(): KaznacheiBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = window.KaznacheiBridge;
  return bridge && typeof bridge.installUpdate === "function" ? bridge : null;
}

export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  // v2.1.0 (C24): чанковая конвертация — для больших бэкапов (до 50 МБ)
  // посимвольная конкатенация резко росла по памяти/времени.
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** Сохранение файла: через мост на Android, иначе — браузерная загрузка. */
export function saveOrDownload(filename: string, content: string, mimeType: string): "bridge" | "browser" {
  const bridge = getBridge();
  if (bridge && typeof bridge.saveFile === "function") {
    bridge.saveFile(filename, utf8ToBase64(content), mimeType);
    return "bridge";
  }
  const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // v2.1.0 (C24): отложенный revoke — мгновенный отзов URL до того, как
  // браузер в некоторых средах (Firefox/WebView) начал выгрузку файла.
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return "browser";
}
