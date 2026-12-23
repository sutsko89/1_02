/**
 * v2.0.0 (T4.1): ПИН-код — PBKDF2-SHA256 (Web Crypto), персистентная
 * блокировка (5 ошибок → 30 с, нарастающий ×2), автоблокировка
 * («Сразу»/«1 мин»/«5 мин»). Строго локально, без записи ПИНа в хранилище.
 */
import { describe, expect, it } from "vitest";
import {
  PIN_BASE_LOCK_SECONDS,
  PIN_MAX_ATTEMPTS,
  PIN_MAX_LOCK_SECONDS,
  createPinSecret,
  isPinLocked,
  pinLockAfterFailure,
  pinLockReset,
  pinLockSecondsLeft,
  shouldLockOnVisible,
  validatePinFormat,
  verifyPin,
} from "@/domain/pin";

describe("T4.1 — формат ПИНа", () => {
  it("4–6 цифр корректны, остальное — ошибка", () => {
    expect(validatePinFormat("1234")).toBeNull();
    expect(validatePinFormat("123456")).toBeNull();
    expect(validatePinFormat("123")).not.toBeNull();
    expect(validatePinFormat("1234567")).not.toBeNull();
    expect(validatePinFormat("12a4")).not.toBeNull();
    expect(validatePinFormat("")).not.toBeNull();
  });
});

describe("T4.1 — PBKDF2-SHA256 хэш и проверка", () => {
  it("соль уникальна, хэш не равен ПИНу, итерации ≥ 100000", async () => {
    const a = await createPinSecret("1234");
    const b = await createPinSecret("1234");
    expect(a.salt).not.toBe(b.salt);
    expect(a.hash).not.toBe("1234");
    expect(a.iterations).toBeGreaterThanOrEqual(100_000);
    expect(a.hash).not.toContain("1234");
  });

  it("verifyPin: верный ПИН проходит, неверный — нет", async () => {
    const secret = await createPinSecret("1357");
    expect(await verifyPin("1357", secret)).toBe(true);
    expect(await verifyPin("1358", secret)).toBe(false);
    expect(await verifyPin("135", secret)).toBe(false);
  });
});

describe("T4.1 — персистентная блокировка по ошибкам", () => {
  const now = "2026-12-23T10:00:00.000Z";

  it("первые 4 ошибки не блокируют", () => {
    let state = pinLockReset();
    for (let i = 1; i < PIN_MAX_ATTEMPTS; i++) {
      state = pinLockAfterFailure(state, now);
      expect(state.failedAttempts).toBe(i);
      expect(state.lockUntil).toBeNull();
    }
  });

  it("после 5 ошибок — блокировка на 30 с", () => {
    let state = pinLockReset();
    for (let i = 0; i < PIN_MAX_ATTEMPTS; i++) state = pinLockAfterFailure(state, now);
    expect(state.failedAttempts).toBe(5);
    expect(state.lockUntil).not.toBeNull();
    const seconds = pinLockSecondsLeft(state.lockUntil, now);
    expect(seconds).toBe(PIN_BASE_LOCK_SECONDS);
    expect(isPinLocked(state.lockUntil, now)).toBe(true);
    expect(isPinLocked(state.lockUntil, "2026-12-23T10:00:31.000Z")).toBe(false);
  });

  it("таймаут нарастает: 10 ошибок → 60 с, 15 ошибок → 120 с", () => {
    let state = pinLockReset();
    for (let i = 0; i < 10; i++) state = pinLockAfterFailure(state, now);
    expect(pinLockSecondsLeft(state.lockUntil, now)).toBe(60);
    for (let i = 10; i < 15; i++) state = pinLockAfterFailure(state, now);
    expect(pinLockSecondsLeft(state.lockUntil, now)).toBe(120);
  });

  it("C20: экспоненциальный таймаут ограничен потолком (30 мин)", () => {
    let state = pinLockReset();
    for (let i = 0; i < 40 * PIN_MAX_ATTEMPTS; i++) state = pinLockAfterFailure(state, now);
    // 40 раундов без потолка дали бы 30 с × 2^39 ≈ 16 409 лет.
    expect(pinLockSecondsLeft(state.lockUntil, now)).toBe(PIN_MAX_LOCK_SECONDS);
    expect(PIN_MAX_LOCK_SECONDS).toBe(1800);
  });

  it("счётчик переживает перезапуск (состояние хранится в IndexedDB, здесь — чистая логика)", () => {
    const state = { failedAttempts: 4, lockUntil: null };
    const after = pinLockAfterFailure(state, now);
    expect(after.failedAttempts).toBe(5);
    expect(after.lockUntil).not.toBeNull();
    expect(pinLockReset()).toEqual({ failedAttempts: 0, lockUntil: null });
  });
});

describe("T4.1 — автоблокировка по visibilitychange", () => {
  const now = 1_800_000_000_000;

  it("скрытия не было — не блокировать", () => {
    expect(shouldLockOnVisible(null, 0, now)).toBe(false);
    expect(shouldLockOnVisible(Number.NaN, 0, now)).toBe(false);
  });

  it("«Сразу» (0 с) — блокировать при любом скрытии", () => {
    expect(shouldLockOnVisible(now - 1, 0, now)).toBe(true);
  });

  it("1 минута: 30 с назад — нет, 61 с назад — да", () => {
    expect(shouldLockOnVisible(now - 30_000, 60, now)).toBe(false);
    expect(shouldLockOnVisible(now - 61_000, 60, now)).toBe(true);
  });

  it("5 минут: 4 мин 59 с — нет, 5 мин 1 с — да", () => {
    expect(shouldLockOnVisible(now - 299_000, 300, now)).toBe(false);
    expect(shouldLockOnVisible(now - 301_000, 300, now)).toBe(true);
  });
});
