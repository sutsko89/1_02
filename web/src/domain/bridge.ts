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
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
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
  URL.revokeObjectURL(url);
  return "browser";
}
