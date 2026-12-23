/**
 * T4.1 (v2.0.0): опциональный ПИН-код — строго локальная защита (НЕ
 * синхронизируется, в sync_outbox не попадает — saveLocalSettings пишет
 * только LocalDeviceSettings).
 *
 *  - ПИН: 4–6 ASCII-цифр;
 *  - хранение: random соль 16 байт + PBKDF2-SHA256 (100 000 итераций) через
 *    Web Crypto; в LocalDeviceSettings (IndexedDB) лежит ТОЛЬКО соль/хэш/
 *    параметры — сам ПИН нигде не сохраняется;
 *  - персистентный счётчик ошибок и lockUntil в IndexedDB: после 5 ошибок
 *    подряд — таймаут 30 с, нарастающий вдвое за каждый следующий раунд из 5
 *    (30 с → 1 мин → 2 мин → …), НЕ сбрасывается перезапуском APK;
 *  - предупреждение пользователю: при утере ПИНа без биометрии сброс только
 *    очисткой данных приложения.
 */

export const PBKDF2_ITERATIONS = 100_000;
export const PIN_SALT_BYTES = 16;
export const PIN_MIN_LEN = 4;
export const PIN_MAX_LEN = 6;
export const PIN_MAX_ATTEMPTS = 5;
export const PIN_BASE_LOCK_SECONDS = 30;
/** v2.1.0 (C20): потолок экспоненциального таймаута (30 мин) — без него
 * счётчик ×2 за каждый раунд из 5 ошибок растёт неограниченно. */
export const PIN_MAX_LOCK_SECONDS = 1800;

import type { PinSecret } from "@/db/schema";

export type { PinSecret };

/** Валидация формата ПИНа; null — корректен. */
export function validatePinFormat(pin: string): string | null {
  if (!new RegExp(`^\\d{${PIN_MIN_LEN},${PIN_MAX_LEN}}$`).test(pin)) {
    return `ПИН — от ${PIN_MIN_LEN} до ${PIN_MAX_LEN} цифр`;
  }
  return null;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** PBKDF2-SHA256 → base64(256 бит). */
async function derivePin(pin: string, saltB64: string, iterations: number): Promise<string> {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("Web Crypto недоступен — ПИН-защита не поддерживается в этой среде");
  }
  const keyMaterial = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromBase64(saltB64) as unknown as BufferSource, iterations },
    keyMaterial,
    256,
  );
  return toBase64(new Uint8Array(bits));
}

/** Создание секрета для нового ПИНа (соль + хэш). Бросает при неверном формате. */
export async function createPinSecret(pin: string): Promise<PinSecret> {
  const error = validatePinFormat(pin);
  if (error) throw new Error(error);
  const saltB64 = toBase64(crypto.getRandomValues(new Uint8Array(PIN_SALT_BYTES)));
  const hash = await derivePin(pin, saltB64, PBKDF2_ITERATIONS);
  return { salt: saltB64, hash, iterations: PBKDF2_ITERATIONS };
}

/** Проверка ПИНа против секрета (сравнение в псевдопостоянном времени). */
export async function verifyPin(pin: string, secret: PinSecret): Promise<boolean> {
  let computed: string;
  try {
    computed = await derivePin(pin, secret.salt, secret.iterations);
  } catch {
    return false;
  }
  if (computed.length !== secret.hash.length) return false;
  let diff = 0;
  for (let i = 0; i < computed.length; i++) diff |= computed.charCodeAt(i) ^ secret.hash.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Блокировка по ошибкам (персистентная, нарастающая)
// ---------------------------------------------------------------------------

export interface PinLockState {
  failedAttempts: number;
  lockUntil: string | null;
}

/** Состояние после ещё одной неудачной попытки. */
export function pinLockAfterFailure(state: PinLockState, nowIso: string): PinLockState {
  const failedAttempts = state.failedAttempts + 1;
  if (failedAttempts % PIN_MAX_ATTEMPTS !== 0) {
    return { failedAttempts, lockUntil: null };
  }
  const round = Math.floor(failedAttempts / PIN_MAX_ATTEMPTS); // 1-й, 2-й, 3-й раунд из 5…
  // v2.1.0 (C20): потолок PIN_MAX_LOCK_SECONDS (30 мин) — без него
  // экспоненциальный рост 30 с ×2 не ограничен.
  const seconds = Math.min(PIN_BASE_LOCK_SECONDS * Math.pow(2, round - 1), PIN_MAX_LOCK_SECONDS);
  const lockUntil = new Date(Date.parse(nowIso) + seconds * 1000).toISOString();
  return { failedAttempts, lockUntil };
}

/** Сброс счётчика (успешный вход / установка нового ПИНа). */
export function pinLockReset(): PinLockState {
  return { failedAttempts: 0, lockUntil: null };
}

/** Заблокирован ли ввод прямо сейчас. */
export function isPinLocked(lockUntil: string | null, nowIso: string): boolean {
  if (!lockUntil) return false;
  const until = Date.parse(lockUntil);
  const now = Date.parse(nowIso);
  if (Number.isNaN(until) || Number.isNaN(now)) return false;
  return until > now;
}

/** Сколько секунд осталось до разблокировки ввода. */
export function pinLockSecondsLeft(lockUntil: string | null, nowIso: string): number {
  if (!lockUntil) return 0;
  const until = Date.parse(lockUntil);
  const now = Date.parse(nowIso);
  if (Number.isNaN(until) || Number.isNaN(now)) return 0;
  return Math.max(0, Math.ceil((until - now) / 1000));
}

// ---------------------------------------------------------------------------
// Автоблокировка (visibilitychange / onPause): «Сразу» / 1 мин / 5 мин
// ---------------------------------------------------------------------------

/**
 * Решение при возврате приложения на передний план: блокировать ли экран.
 * lastHiddenAtMs — момент сворачивания (localStorage, переживает перезапуск
 * APK); autoLockSeconds 0 = «Сразу».
 */
export function shouldLockOnVisible(lastHiddenAtMs: number | null, autoLockSeconds: number, nowMs: number): boolean {
  if (lastHiddenAtMs === null || Number.isNaN(lastHiddenAtMs)) return false;
  if (autoLockSeconds <= 0) return true;
  return nowMs - lastHiddenAtMs >= autoLockSeconds * 1000;
}

/** Ключ localStorage: момент сворачивания приложения (для автоблокировки). */
export const LOCK_HIDDEN_AT_KEY = "kaznachei-lock-hidden-at";
