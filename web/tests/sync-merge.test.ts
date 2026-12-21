/** T2.3/T2.7 DoD: LWW-слияние (updatedAt → deviceId), tombstones, дрейф часов. */
import { describe, expect, it } from "vitest";
import { detectClockDrift, mergeRemoteChanges, MergeableEntity, remoteWins } from "@/domain/sync/merge";

function e(id: string, updatedAt: string, deviceId: string, deletedAt: string | null = null): MergeableEntity {
  return { id, updatedAt, deletedAt, deviceId };
}

describe("sync/merge: LWW", () => {
  it("свежий updatedAt побеждает", () => {
    expect(remoteWins(e("x", "2026-01-01T10:00:00Z", "a"), e("x", "2026-01-01T11:00:00Z", "b"))).toBe(true);
    expect(remoteWins(e("x", "2026-01-01T11:00:00Z", "a"), e("x", "2026-01-01T10:00:00Z", "b"))).toBe(false);
  });

  it("при равенстве updatedAt — больший deviceId", () => {
    expect(remoteWins(e("x", "2026-01-01T10:00:00Z", "a"), e("x", "2026-01-01T10:00:00Z", "b"))).toBe(true);
    expect(remoteWins(e("x", "2026-01-01T10:00:00Z", "b"), e("x", "2026-01-01T10:00:00Z", "a"))).toBe(false);
  });

  it("mergeRemoteChanges: нет локальной — применяется; старая — пропускается", () => {
    const local = new Map([
      ["kept", e("kept", "2026-01-02T00:00:00Z", "dev-1")],
      ["tie", e("tie", "2026-01-02T00:00:00Z", "zzz")],
    ]);
    const { toWrite, stats } = mergeRemoteChanges(local, [
      e("new", "2026-01-01T00:00:00Z", "dev-2"),
      e("kept", "2026-01-01T00:00:00Z", "dev-2"), // старее локальной
      e("tie", "2026-01-02T00:00:00Z", "aaa"), // ничья — deviceId меньше
    ]);
    expect(toWrite.map((x) => x.id)).toEqual(["new"]);
    expect(stats.applied).toBe(1);
    expect(stats.skipped).toBe(2);
  });

  it("tombstone: свежее удаление применяется, старое не воскрешает живую запись", () => {
    const local = new Map<string, MergeableEntity>([
      ["alive", e("alive", "2026-01-01T00:00:00Z", "dev-1")],
      ["dead", e("dead", "2026-01-01T00:00:00Z", "dev-1", "2026-01-02T00:00:00Z")],
    ]);
    const { toWrite, stats } = mergeRemoteChanges(local, [
      e("alive", "2026-01-03T00:00:00Z", "dev-2", "2026-01-03T00:00:00Z"), // свежий tombstone
      e("dead", "2026-01-01T12:00:00Z", "dev-2"), // старее tombstone — пропуск
    ]);
    expect(toWrite.map((x) => x.id)).toEqual(["alive"]);
    expect(toWrite[0].deletedAt).toBe("2026-01-03T00:00:00Z");
    expect(stats.tombstones).toBe(1);
    // удалённая запись НЕ воскресла от старой правки
    expect(local.get("dead")!.deletedAt).toBe("2026-01-02T00:00:00Z");
  });
});

describe("sync/merge: дрейф часов (T2.7)", () => {
  it("в пределах порога — null", () => {
    expect(detectClockDrift("2026-01-01T10:00:00Z", ["2026-01-01T10:01:00Z", "2026-01-01T09:59:30Z"])).toBeNull();
    expect(detectClockDrift("2026-01-01T10:00:00Z", [])).toBeNull();
  });

  it("медиана смещения при дрейфе > 2 минут", () => {
    const drift = detectClockDrift("2026-01-01T10:00:00Z", [
      "2026-01-01T11:00:00Z",
      "2026-01-01T11:01:00Z",
      "2026-01-01T10:59:00Z",
    ]);
    expect(drift).toBe(60_000 * 60); // чужие часы на час впереди → это устройство отстаёт
  });

  it("порог учитывается по модулю (спешащие часы тоже сигнал)", () => {
    const drift = detectClockDrift("2026-01-01T10:00:00Z", ["2026-01-01T09:00:00Z"], 120_000);
    expect(drift).toBe(-60 * 60 * 1000);
  });
});
