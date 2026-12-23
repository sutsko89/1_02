"use client";

/**
 * T4.1 (v2.0.0): экран блокировки — ПИН 4–6 цифр и/или биометрия.
 * Строго локально: ничего не синхронизируется. Системный «Назад» при
 * активном экране перехватывается нативно (bridge.setLockGuard →
 * moveTaskToBack), обойти экран нельзя — он корневое состояние App.
 *
 * Персистентная блокировка: счётчик ошибок и lockUntil живут в IndexedDB
 * (LocalDeviceSettings) и НЕ сбрасываются перезапуском APK. После 5 ошибок
 * подряд ввод блокируется на 30 с (нарастающий таймаут ×2 за каждый
 * следующий раунд из 5).
 */
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { PinSecret } from "@/db/schema";
import { saveLocalSettings } from "@/db/repo";
import { getBridge } from "@/domain/bridge";
import {
  PIN_MAX_ATTEMPTS,
  isPinLocked,
  pinLockAfterFailure,
  pinLockSecondsLeft,
  verifyPin,
} from "@/domain/pin";

type BiometricOutcome = "ok" | "failed" | "error" | "pending";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function biometricOnce(): Promise<BiometricOutcome> {
  const bridge = getBridge();
  if (!bridge || typeof bridge.biometricPoll !== "function") return "error";
  try {
    const raw = bridge.biometricPoll();
    if (!raw) return "pending";
    const parsed = JSON.parse(raw) as { state?: string };
    if (parsed.state === "ok") return "ok";
    if (parsed.state === "failed") return "failed";
    if (parsed.state === "error") return "error";
    return "pending";
  } catch {
    return "pending";
  }
}

export function LockScreen({
  pin,
  biometricEnabled,
  initialLockUntil,
  initialFailedAttempts,
  onUnlock,
}: {
  /** Секрет ПИНа (null — ПИН не установлен, экран не показывается). */
  pin: PinSecret | null;
  biometricEnabled: boolean;
  initialLockUntil: string | null;
  initialFailedAttempts: number;
  onUnlock: () => void;
}): ReactNode {
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [lockLeft, setLockLeft] = useState(() => pinLockSecondsLeft(initialLockUntil, new Date().toISOString()));
  const [bioRunning, setBioRunning] = useState(false);
  const lockUntilRef = useRef(initialLockUntil);
  const failedRef = useRef(initialFailedAttempts);
  const bioStartedRef = useRef(false);
  // v2.0.1: экран размонтирован — цикл опроса биометрии прекращается.
  const bioCancelledRef = useRef(false);

  useEffect(() => {
    return () => {
      bioCancelledRef.current = true;
    };
  }, []);

  const nowIso = useCallback((): string => new Date().toISOString(), []);

  // Тик обратного отсчёта блокировки (1 раз в секунду).
  useEffect(() => {
    const timer = setInterval(() => {
      setLockLeft(pinLockSecondsLeft(lockUntilRef.current, nowIso()));
    }, 1000);
    return () => clearInterval(timer);
  }, [nowIso]);

  const unlock = useCallback((): void => {
    onUnlock();
  }, [onUnlock]);

  const startBiometric = useCallback(async (): Promise<void> => {
    const bridge = getBridge();
    if (!bridge || typeof bridge.promptBiometric !== "function") return;
    const res = bridge.promptBiometric();
    if (res !== "ok") return;
    bioCancelledRef.current = false;
    setBioRunning(true);
    // v2.0.1: опрос статуса каждые 250 мс (было 1 с — заметная задержка между
    // сканом и разблокировкой); суммарное окно ожидания прежнее, 3 мин.
    // bioCancelledRef: при размонтировании экрана цикл тихо прекращается
    // (не трогает state и не вызывает unlock).
    for (let i = 0; i < 720; i++) {
      await sleep(250);
      if (bioCancelledRef.current) return;
      const outcome = await biometricOnce();
      if (outcome === "ok") {
        // v2.1.0 (C21): после await компонент мог размонтироваться —
        // не трогаем state и не разблокируем.
        if (bioCancelledRef.current) return;
        // Биометрия прошла — счётчик ошибок сбрасывается.
        await saveLocalSettings({ pinFailedAttempts: 0, pinLockUntil: null }).catch(() => undefined);
        setBioRunning(false);
        unlock();
        return;
      }
      if (bioCancelledRef.current) return;
      if (outcome === "failed") {
        setBioRunning(false);
        setError("Биометрия не пройдена — введите ПИН");
        return;
      }
      if (outcome === "error") {
        setBioRunning(false);
        setError("Биометрия недоступна — введите ПИН");
        return;
      }
    }
    setBioRunning(false);
    setError("Время ожидания биометрии истекло — введите ПИН");
  }, [unlock]);

  // Автозапуск биометрии один раз при показе экрана.
  useEffect(() => {
    if (bioStartedRef.current) return;
    bioStartedRef.current = true;
    if (biometricEnabled && !isPinLocked(lockUntilRef.current, nowIso())) {
      void startBiometric();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = useCallback(async (): Promise<void> => {
    if (!pin || checking) return;
    if (isPinLocked(lockUntilRef.current, nowIso())) {
      setLockLeft(pinLockSecondsLeft(lockUntilRef.current, nowIso()));
      setError(null);
      return;
    }
    if (!code) return;
    setChecking(true);
    const ok = await verifyPin(code, pin);
    if (ok) {
      await saveLocalSettings({ pinFailedAttempts: 0, pinLockUntil: null }).catch(() => undefined);
      unlock();
      return;
    }
    const next = pinLockAfterFailure({ failedAttempts: failedRef.current, lockUntil: lockUntilRef.current }, nowIso());
    await saveLocalSettings({ pinFailedAttempts: next.failedAttempts, pinLockUntil: next.lockUntil }).catch(() => undefined);
    failedRef.current = next.failedAttempts;
    lockUntilRef.current = next.lockUntil;
    setCode("");
    setLockLeft(pinLockSecondsLeft(next.lockUntil, nowIso()));
    if (next.lockUntil) {
      setError(`Ввод заблокирован на ${pinLockSecondsLeft(next.lockUntil, nowIso())} с — слишком много попыток`);
    } else {
      const left = PIN_MAX_ATTEMPTS - (next.failedAttempts % PIN_MAX_ATTEMPTS);
      setError(`Неверный ПИН · до блокировки: ${left} ${left === 1 ? "попытка" : "попытки"}`);
    }
    setChecking(false);
  }, [checking, code, nowIso, pin, unlock]);

  function press(digit: string): void {
    if (checking || lockLeft > 0) return;
    setError(null);
    setCode((prev) => (prev.length >= 6 ? prev : prev + digit));
  }

  function backspace(): void {
    setCode((prev) => prev.slice(0, -1));
  }

  const locked = lockLeft > 0;

  return (
    // v2.1.0 (C21): overflow-y-auto + my-auto — на низких экранах (клавиатура
    // в ландшафте) содержимое экрана блокировки прокручивается вместо обрезки.
    <div className="flex h-dvh flex-col overflow-y-auto bg-bg px-6 py-6">
      <div className="my-auto flex w-full max-w-[320px] flex-col items-center self-center">
        <div className="flex h-14 w-14 items-center justify-center rounded-full bg-emerald-600/10 text-3xl">🔒</div>
        <h1 className="mt-3 text-lg font-semibold text-main">Казначей заблокирован</h1>
        <p className="mt-1 text-xs text-muted">Введите ПИН (4–6 цифр)</p>

      {/* Индикатор введённых цифр (позиции 4–6). */}
      <div className="mt-5 flex gap-2" aria-label="Введено цифр">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <span
            key={i}
            className={`h-3 w-3 rounded-full ${i < code.length ? "bg-emerald-600" : "bg-surface-3"}`}
          />
        ))}
      </div>

      {error && <p className="mt-3 max-w-xs text-center text-xs text-red-500">{error}</p>}
      {locked && (
        <p className="mt-3 rounded-lg bg-amber-500/10 px-3 py-1.5 text-xs text-amber-600">
          Подождите {lockLeft} с — слишком много неудачных попыток
        </p>
      )}

      {/* Клавиатура 3×4. */}
      <div className="mt-6 grid w-full max-w-[260px] grid-cols-3 gap-2">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => (
          <button
            key={d}
            onClick={() => press(d)}
            disabled={locked}
            className="rounded-xl bg-surface py-3.5 text-xl font-semibold text-main active:bg-surface-3 disabled:opacity-40"
          >
            {d}
          </button>
        ))}
        <button
          onClick={() => void startBiometric()}
          disabled={locked || !biometricEnabled || bioRunning}
          className={`rounded-xl py-3.5 text-xl disabled:opacity-40 ${biometricEnabled ? "bg-surface text-main active:bg-surface-3" : "bg-transparent opacity-0"}`}
          aria-label={biometricEnabled ? "Войти по биометрии" : undefined}
          title={biometricEnabled ? "Войти по биометрии" : undefined}
        >
          {bioRunning ? "…" : "👆"}
        </button>
        <button
          onClick={() => press("0")}
          disabled={locked}
          className="rounded-xl bg-surface py-3.5 text-xl font-semibold text-main active:bg-surface-3 disabled:opacity-40"
        >
          0
        </button>
        <button
          onClick={backspace}
          disabled={locked || checking}
          className="rounded-xl bg-surface py-3.5 text-xl text-main active:bg-surface-3 disabled:opacity-40"
          aria-label="Стереть"
        >
          ⌫
        </button>
      </div>

      <button
        onClick={() => void submit()}
        disabled={locked || checking || code.length === 0}
        className="mt-5 w-full max-w-[260px] rounded-xl bg-emerald-600 py-3 text-sm font-semibold text-white active:bg-emerald-700 disabled:opacity-50"
      >
        {checking ? "Проверяем…" : "Разблокировать"}
      </button>

      <p className="mt-6 max-w-xs text-center text-[10px] text-faint">
        При утере ПИНа (если биометрия не настроена) восстановить доступ можно
        только очисткой данных приложения.
      </p>
      </div>
    </div>
  );
}
