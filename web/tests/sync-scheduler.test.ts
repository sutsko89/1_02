/** T2.3: планировщик синка — мьютекс, debounce, экспоненциальный backoff. */
import { describe, expect, it, vi } from "vitest";
import { BACKOFF_STEPS_MS, SyncScheduler } from "@/domain/sync/scheduler";

describe("sync/scheduler", () => {
  it("мьютекс: второй запуск во время цикла ставится в очередь", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let runs = 0;
    const scheduler = new SyncScheduler({
      run: async () => {
        runs += 1;
        await gate;
        return { status: "ok" };
      },
    });
    const first = scheduler.syncNow();
    const second = await scheduler.syncNow(); // должен вернуть null (уже идёт)
    expect(second).toBeNull();
    release!();
    const r1 = await first;
    expect(r1?.status).toBe("ok");
    // queued-проход выполняется после завершения первого.
    await vi.waitFor(() => expect(runs).toBe(2));
  });

  it("успех сбрасывает backoff, ошибка планирует повтор по экспоненте", async () => {
    vi.useFakeTimers();
    let fail = true;
    let runs = 0;
    const scheduler = new SyncScheduler({
      run: async () => {
        runs += 1;
        return fail ? { status: "error", error: "x" } : { status: "ok" };
      },
    });
    await scheduler.syncNow();
    expect(runs).toBe(1);
    expect(scheduler.nextRetryAt).not.toBeNull();
    // Через 5 с (первый шаг) — повтор, снова ошибка → следующий шаг 15 с.
    await vi.advanceTimersByTimeAsync(BACKOFF_STEPS_MS[0]);
    expect(runs).toBe(2);
    await scheduler.syncNow(); // ручной запуск тоже ошибочен (runs = 3, шаг уже 60 с)
    await vi.advanceTimersByTimeAsync(BACKOFF_STEPS_MS[2]);
    expect(runs).toBeGreaterThanOrEqual(4);
    // Успех — таймер снят.
    fail = false;
    await scheduler.syncNow();
    expect(scheduler.nextRetryAt).toBeNull();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(runs).toBeLessThan(10);
    vi.useRealTimers();
  });

  it("notifyChange debounce: несколько изменений → один цикл", async () => {
    vi.useFakeTimers();
    let runs = 0;
    const scheduler = new SyncScheduler({
      run: async () => {
        runs += 1;
        return { status: "ok" };
      },
    });
    scheduler.notifyChange(1000);
    scheduler.notifyChange(1000);
    scheduler.notifyChange(1000);
    await vi.advanceTimersByTimeAsync(500);
    expect(runs).toBe(0);
    await vi.advanceTimersByTimeAsync(600);
    await vi.waitFor(() => expect(runs).toBe(1));
    vi.useRealTimers();
  });
});
