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

// ---------------------------------------------------------------------------
// T3.6: авто-курсы ЦБ РФ (cbr-xml-daily.ru) — ЛОКАЛЬНЫЙ КЭШ устройства.
// Записи source: "auto" НЕ попадают в sync_outbox и НЕ синхронизируются
// (фильтр isSyncableEntity в domain/sync/batches.ts пропускает только manual).
// ---------------------------------------------------------------------------

/** Бесплатный эндпоинт ЦБ РФ (JSON, CORS — Access-Control-Allow-Origin: *). */
export const CBR_DAILY_URL = "https://www.cbr-xml-daily.ru/daily_json.js";

/** Парсинг daily_json.js: { Valute: { USD: { Nominal, Value, CharCode }, ... } }. */
export function parseCbrRates(json: string, baseCurrency: string): Array<{ from: string; to: string; rate: number }> {
  const data = JSON.parse(json) as { Valute?: Record<string, { CharCode?: string; Nominal?: number; Value?: number }> };
  const valute = data.Valute ?? {};
  // Курс X→RUB: (Value / Nominal) рублей за 1 единицу X.
  const rubPerUnit = new Map<string, number>();
  for (const v of Object.values(valute)) {
    const code = (v.CharCode ?? "").toUpperCase();
    if (!/^[A-Z]{3}$/.test(code)) continue;
    const nominal = v.Nominal ?? 0;
    const value = v.Value ?? 0;
    if (nominal <= 0 || value <= 0) continue;
    rubPerUnit.set(code, value / nominal);
  }
  const out: Array<{ from: string; to: string; rate: number }> = [];
  const base = baseCurrency.toUpperCase();
  if (base === "RUB") {
    // v1.8.1: RUB→RUB не сохраняем (курс 1, pickRate возвращает 1 сам).
    for (const [code, rub] of rubPerUnit) out.push({ from: code, to: "RUB", rate: rub });
    return out;
  }
  // Не-RUB база: кросс-курсы через рубль (base должен быть в Valute).
  const baseRub = rubPerUnit.get(base);
  if (baseRub === undefined) return out; // базы нет в ответе ЦБ — курсов не даём
  for (const [code, rub] of rubPerUnit) {
    if (code === base) continue;
    // 1 code = rub RUB = rub / baseRub (единиц base)
    out.push({ from: code, to: base, rate: rub / baseRub });
  }
  // v1.8.1: RUB отсутствует в Valute — добавляем обратную пару явно,
  // иначе RUB-счета при не-RUB базе теряют курс.
  out.push({ from: "RUB", to: base, rate: 1 / baseRub });
  return out;
}

export interface RateFetchBridge {
  /** Нативный GET текста (WebView, CORS-проблемы). Возвращает текст или null. */
  fetchText?(url: string): string | null;
}

export interface RateFetchResult {
  ok: boolean;
  /** Способ получения: "fetch" (браузерный) или "bridge" (нативный мост). */
  via?: "fetch" | "bridge";
  error?: string;
}

/**
 * Загрузка дневных курсов ЦБ РФ и сохранение их как source: "auto"
 * (локальный кэш, БЕЗ sync_outbox). Стратегия: сначала window.fetch
 * (cbr-xml-daily.ru отдаёт CORS-заголовки); при отказе (WebView/офлайн-CORS)
 * — нативный мост KaznacheiBridge.fetchText с allowlist домена ЦБ.
 */
export async function refreshAutoRatesFromCbr(
  baseCurrency: string,
  saveAuto: (rates: Array<{ from: string; to: string; rate: number }>) => Promise<void>,
  bridge?: RateFetchBridge | null,
): Promise<RateFetchResult> {
  let text: string | null = null;
  let via: "fetch" | "bridge" | null = null;
  let lastError = "";
  try {
    if (typeof fetch === "function") {
      const res = await fetch(CBR_DAILY_URL, { cache: "no-store" });
      if (res.ok) {
        text = await res.text();
        via = "fetch";
      } else {
        lastError = `HTTP ${res.status}`;
      }
    }
  } catch (e) {
    lastError = e instanceof Error ? e.message : String(e);
  }
  if (text === null && bridge && typeof bridge.fetchText === "function") {
    text = bridge.fetchText(CBR_DAILY_URL);
    if (text !== null) via = "bridge";
  }
  if (text === null) {
    return { ok: false, error: via === null && lastError ? `Курсы недоступны: ${lastError}` : "Курсы недоступны (нет сети)" };
  }
  let parsed: Array<{ from: string; to: string; rate: number }>;
  try {
    parsed = parseCbrRates(text, baseCurrency);
  } catch {
    return { ok: false, error: "Некорректный ответ ЦБ РФ" };
  }
  if (parsed.length === 0) return { ok: false, error: "В ответе ЦБ РФ нет подходящих валют" };
  await saveAuto(parsed);
  return { ok: true, via: via ?? undefined };
}
