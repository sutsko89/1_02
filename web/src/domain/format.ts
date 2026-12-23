/** Форматирование дат/месяцев (реплика v1.4.0) и служебные константы UI. */

/**
 * Локальная ISO-дата из Date (v1.5.1, P1): календарный день в ЧАСОВОМ ПОЯСЕ
 * устройства, а не в UTC. `toISOString().slice(0, 10)` во Владивостоке (UTC+10)
 * до 10:00 утра возвращает ВЧЕРАШНИЙ день: «Сегодня» в ленте, свайп-дублирование
 * на сегодня и даты автоплатежей уезжали на сутки назад.
 */
export function localIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function localTodayIso(): string {
  return localIso(new Date());
}

export function todayIso(): string {
  return localTodayIso();
}

export function yesterdayIso(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return localIso(d);
}

/** "Сегодня" / "Вчера" / "5 марта". */
export function dayLabel(date: string): string {
  const d = new Date(`${date}T00:00:00`);
  if (date === todayIso()) return "Сегодня";
  if (date === yesterdayIso()) return "Вчера";
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
}

/** "янв" из "2026-01". */
export function monthLabel(monthKey: string): string {
  return new Date(`${monthKey}-01T00:00:00`)
    .toLocaleDateString("ru-RU", { month: "short" })
    .replace(".", "");
}

export function monthRange(monthKey: string): { from: string; to: string } {
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const next = month === 12 ? `${year + 1}-01-01` : `${monthKey.slice(0, 4)}-${String(month + 1).padStart(2, "0")}-01`;
  return { from: `${monthKey}-01`, to: next };
}

/** Палитра v1.4.0 для графиков. */
export const CHART_COLORS = [
  "#2E7D32",
  "#1976D2",
  "#E53935",
  "#F9A825",
  "#8E24AA",
  "#00897B",
  "#F4511E",
  "#3949AB",
  "#6D4C41",
  "#546E7A",
] as const;

/** Иконки счетов v1.4.0. */
export const ACCOUNT_ICONS = ["💳", "💵", "🏦", "🪙", "📱", "💻", "🚗", "🏠", "🎁", "🧾"] as const;

/** Метки периодичности v1.4.0 (+yearly из схемы v2). */
export const FREQUENCY_LABELS: Record<string, string> = {
  daily: "Ежедневно",
  weekly: "Еженедельно",
  monthly: "Ежемесячно",
  yearly: "Ежегодно",
};

/** Валидации (реплика v1.4.0). */
export function validateAmount(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value <= 0 ? "Сумма операции должна быть положительной" : null;
  }
  return "Сумма должна быть числом";
}

export function validateDate(value: string): string | null {
  if (value && typeof value === "string") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Дата должна быть в формате YYYY-MM-DD";
    const t = Date.parse(`${value}T00:00:00Z`);
    if (Number.isNaN(t)) return `Некорректная дата: ${value}`;
    // v2.1.0 (C20): calendar round-trip — Date нормализует 2026-02-31 в
    // 2026-03-03 (NaN не даёт), поэтому сверяем компоненты обратно.
    const d = new Date(t);
    const ok =
      d.getUTCFullYear() === Number(value.slice(0, 4)) &&
      d.getUTCMonth() + 1 === Number(value.slice(5, 7)) &&
      d.getUTCDate() === Number(value.slice(8, 10));
    return ok ? null : `Некорректная дата: ${value}`;
  }
  return "Дата должна быть непустой строкой";
}

export function validateCurrency(value: string): string | null {
  if (value && typeof value === "string") {
    return /^[A-Z]{3}$/.test(value) ? null : "Валюта должна быть 3-буквенным кодом (ISO 4217)";
  }
  return "Валюта должна быть непустой строкой";
}

export function validateAccountName(name: string): string | null {
  if (!name || typeof name !== "string") return "Название счёта должно быть непустой строкой";
  const trimmed = name.trim();
  if (trimmed.length === 0) return "Название счёта не может состоять только из пробелов";
  if (trimmed.length > 64) return "Название счёта не должно превышать 64 символа";
  return null;
}

export function validateCategoryName(name: string): string | null {
  if (!name || typeof name !== "string") return "Имя категории должно быть непустой строкой";
  const trimmed = name.trim();
  if (trimmed.length === 0) return "Имя категории не может состоять только из пробелов";
  if (trimmed.length > 64) return "Имя категории не должно превышать 64 символа";
  return /^[\wа-яА-ЯёЁ\s-]+$/.test(trimmed)
    ? null
    : "Имя категории содержит недопустимые символы. Разрешены буквы, цифры, пробелы, дефис и underscore";
}
