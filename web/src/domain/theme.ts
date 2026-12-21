/** Тема (реплика v1.4.0: класс dark на <html> + localStorage). */

export type Theme = "light" | "dark" | "system";

export function applyTheme(theme: Theme): void {
  const prefersDark =
    typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", theme === "dark" || (theme === "system" && prefersDark));
  }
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
