/**
 * Планировщик синхронизации (T2.3): мьютекс против параллельных запусков,
 * debounce после сохранения (3 с), экспоненциальный backoff
 * 5s → 15s → 60s → 5m после сетевых ошибок.
 *
 * Чистая логика без DOM — тестируется в vitest. Триггеры DOM (online,
 * visibilitychange, событие kaznachei-data-changed из db.ts) подключает
 * controller.ts.
 */

export const CHANGE_DEBOUNCE_MS = 3_000;
export const BACKOFF_STEPS_MS = [5_000, 15_000, 60_000, 300_000] as const;

export interface SyncRunResultLite {
  status: "ok" | "error" | "revoked";
  error?: string;
}

export interface SchedulerDeps {
  /** Один цикл синка (runSync). Отсутствует — планировщик ничего не делает. */
  run: () => Promise<SyncRunResultLite>;
}

export class SyncScheduler {
  private running = false;
  private queued = false;
  private failures = 0;
  private changeTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryAt: number | null = null;
  private stopped = false;
  /** Последний результат — для UI (индикатор статуса). */
  lastResult: SyncRunResultLite | null = null;
  /** Хук после каждого цикла (обновление индикатора). */
  onUpdate: ((result: SyncRunResultLite) => void) | null = null;

  constructor(private readonly deps: SchedulerDeps) {}

  /** Активен ли запуск прямо сейчас (для UI). */
  get isRunning(): boolean {
    return this.running;
  }

  /** Сброс backoff после успешного цикла / переподключения. */
  resetBackoff(): void {
    this.failures = 0;
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryAt = null;
  }

  /**
   * Ручной/событийный запуск. Возвращает результат или null (уже шёл цикл —
   * он сам подхватит свежие изменения; повтор ставить не нужно: queued=true).
   */
  async syncNow(): Promise<SyncRunResultLite | null> {
    if (this.stopped) return null;
    if (this.running) {
      this.queued = true;
      return null;
    }
    this.running = true;
    try {
      const result = await this.deps.run();
      this.lastResult = result;
      if (result.status === "ok") {
        this.resetBackoff();
      } else if (result.status === "error") {
        this.scheduleRetry();
      }
      this.onUpdate?.(result);
      return result;
    } finally {
      this.running = false;
      // За время цикла накопились изменения — ещё один проход.
      if (this.queued && !this.stopped) {
        this.queued = false;
        setTimeout(() => {
          void this.syncNow();
        }, 0);
      }
    }
  }

  /** Изменение данных (сохранение операции): debounce 3 с, затем один цикл. */
  notifyChange(delayMs: number = CHANGE_DEBOUNCE_MS): void {
    if (this.stopped) return;
    if (this.changeTimer !== null) clearTimeout(this.changeTimer);
    this.changeTimer = setTimeout(() => {
      this.changeTimer = null;
      void this.syncNow();
    }, delayMs);
  }

  /** Экспоненциальный backoff: 5s → 15s → 60s → 5m (T2.3). */
  private scheduleRetry(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    const step = BACKOFF_STEPS_MS[Math.min(this.failures, BACKOFF_STEPS_MS.length - 1)];
    this.failures += 1;
    this.retryAt = Date.now() + step;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryAt = null;
      void this.syncNow();
    }, step);
  }

  /** Остановка: снять таймеры (перед отключением синка / удалением контекста). */
  stop(): void {
    this.stopped = true;
    if (this.changeTimer !== null) clearTimeout(this.changeTimer);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.changeTimer = null;
    this.retryTimer = null;
    this.retryAt = null;
  }

  /** Возобновление после stop() (переподключение). */
  resume(): void {
    this.stopped = false;
  }

  /** Время (epoch ms) следующей плановой попытки, null — таймера нет. */
  get nextRetryAt(): number | null {
    return this.retryAt;
  }
}
