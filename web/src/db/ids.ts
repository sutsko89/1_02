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

/** Детерминированный ID курса: rate:<FROM>_<TO>. */
export function exchangeRateId(from: string, to: string): string {
  return `rate:${from}_${to}`;
}

export const FAMILY_SETTINGS_ID = "family_settings";
