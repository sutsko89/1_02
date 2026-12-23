/** Генерация идентификаторов (ТЗ 2.1.1: только UUIDv4/ULID). */

export function uuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // Fallback для сред без crypto.randomUUID (тестовые окружения).
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Детерминированный ID автоплатежа: rec:<ruleId>:<YYYY-MM-DD>. */
export function recurringTxId(ruleId: string, date: string): string {
  return `rec:${ruleId}:${date}`;
}

/** Детерминированный ID РУЧНОГО курса: rate:<FROM>_<TO> (синхронизируется). */
export function exchangeRateId(from: string, to: string): string {
  return `rate:${from}_${to}`;
}

/**
 * Детерминированный ID АВТО-курса (v1.8.1): rate:auto:<FROM>_<TO>.
 * Отдельный id от ручного курса: tombstone ручного курса при сбросе в «Авто»
 * больше не перезаписывается локальным авто-курсом и гарантированно уходит
 * в sync на другие устройства.
 */
export function autoExchangeRateId(from: string, to: string): string {
  return `rate:auto:${from}_${to}`;
}

export const FAMILY_SETTINGS_ID = "family_settings";
