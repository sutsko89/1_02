/**
 * Курсы валют (примитивы для T1.1 авторасчёта и T1.5 мультивалютных бюджетов).
 * Полная мультивалютность (авто-API/ручные синхронизируемые курсы) — T3.6;
 * здесь — выбор курса из сохранённых ExchangeRate (manual приоритетнее auto,
 * прямая пара или обратная), с fallback 1.0 при совпадении валют.
 */
import { ExchangeRate } from "@/db/schema";

export interface RateLike {
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  source: "auto" | "manual";
}

/**
 * Курс 1 from = ? to. manual > auto; прямая пара приоритетнее обратной.
 * Возвращает null, если курса нет нигде.
 */
export function pickRate(rates: readonly RateLike[], from: string, to: string): number | null {
  if (from === to) return 1;
  let autoDirect: number | null = null;
  let autoInverse: number | null = null;
  for (const r of rates) {
    if (!Number.isFinite(r.rate) || r.rate <= 0) continue;
    if (r.fromCurrency === from && r.toCurrency === to) {
      if (r.source === "manual") return r.rate;
      autoDirect ??= r.rate;
    } else if (r.fromCurrency === to && r.toCurrency === from) {
      if (r.source === "manual") return 1 / r.rate;
      autoInverse ??= r.rate;
    }
  }
  if (autoDirect !== null) return autoDirect;
  if (autoInverse !== null) return 1 / autoInverse;
  return null;
}

/** Конвертация суммы в минорных единицах (округление half-up). */
export function convertMinor(amountMinor: number, rate: number): number {
  return Math.round(amountMinor * rate);
}

export function toRateLike(r: ExchangeRate): RateLike {
  return { fromCurrency: r.fromCurrency, toCurrency: r.toCurrency, rate: r.rate, source: r.source };
}
