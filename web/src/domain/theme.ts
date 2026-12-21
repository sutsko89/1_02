/** Тема (реплика v1.4.0: класс dark на <html> + localStorage). */

import { getBridge } from "./bridge";

export type Theme = "light" | "dark" | "system";

/** Фон web-темы (--bg в globals.css) — синхронизируется с нативным контейнером. */
const BG_LIGHT = "#F8FAFC";
const BG_DARK = "#0B1220";

export function applyTheme(theme: Theme): void {
  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = theme === "dark" || (theme === "system" && prefersDark);
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", dark);
  }
  // Фон root-контейнера WebView = фон темы (без полос чужого цвета на вырезах).
  getBridge()?.setContainerBackground?.(dark ? BG_DARK : BG_LIGHT);
  try {
    localStorage.setItem("kaznachei-theme", theme);
  } catch {
    // приватный режим — тема не сохранится между сессиями
  }
}

export function themeFromStorage(): Theme {
  try {
    const t = localStorage.getItem("kaznachei-theme");
    return t === "light" || t === "dark" || t === "system" ? t : "system";
  } catch {
    return "system";
  }
}
