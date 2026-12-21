/** Тесты повторяющихся операций: расписание + идемпотентность (v1.4.0 семантика). */
import { describe, expect, it } from "vitest";
import { dueDates, nextOccurrence, isoWeekday } from "@/domain/recurrence";
import type { RecurringRule } from "@/db/schema";

function rule(patch: Partial<RecurringRule>): RecurringRule {
  return {
    id: "rule-1",
    type: "expense",
    amountMinor: 1000,
    currency: "RUB",
    accountId: "acc-1",
    toAccountId: null,
    categoryId: "cat-1",
    description: "",
    tagIds: [],
    frequency: "monthly",
    interval: 1,
    daysOfWeek: null,
    dayOfMonth: null,
    startDate: "2026-01-31",
    endDate: null,
    lastAppliedDate: null,
    skippedDates: [],
    isPaused: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    deletedAt: null,
    deviceId: "dev",
    authorId: "member",
    ...patch,
  };
}

describe("nextOccurrence", () => {
  it("daily: +1 день", () => {
    expect(nextOccurrence(rule({ frequency: "daily" }), "2026-03-01")).toBe("2026-03-02");
  });

  it("weekly с daysOfWeek: ближайший день недели", () => {
    const r = rule({ frequency: "weekly", daysOfWeek: [1, 3] }); // Пн, Ср
    // 2026-03-01 — воскресенье (ISO 7)
    expect(isoWeekday("2026-03-01")).toBe(7);
    expect(nextOccurrence(r, "2026-03-01")).toBe("2026-03-02"); // Пн
    expect(nextOccurrence(r, "2026-03-02")).toBe("2026-03-04"); // Ср
    expect(nextOccurrence(r, "2026-03-04")).toBe("2026-03-09"); // Пн
  });

  it("weekly interval=2 + daysOfWeek: шаг НЕДЕЛИ, а не ближайший выбранный день", () => {
    const r = rule({ frequency: "weekly", interval: 2, daysOfWeek: [1, 3] }); // Пн, Ср раз в 2 недели
    // Активная неделя: Пн 02.03 → Ср 04.03 (та же неделя)
    expect(nextOccurrence(r, "2026-03-02")).toBe("2026-03-04");
    // После Ср 04.03 — активная неделя через 2 недели: Пн 16.03 (раньше было 09.03 — баг)
    expect(nextOccurrence(r, "2026-03-04")).toBe("2026-03-16");
    expect(nextOccurrence(r, "2026-03-16")).toBe("2026-03-18");
    expect(nextOccurrence(r, "2026-03-18")).toBe("2026-03-30");
  });

  it("monthly: клампинг к длине месяца (31 → 28 в феврале)", () => {
    const r = rule({ frequency: "monthly", dayOfMonth: 31 });
    expect(nextOccurrence(r, "2026-01-31")).toBe("2026-02-28");
    expect(nextOccurrence(r, "2026-02-28")).toBe("2026-03-31");
  });

  it("monthly: последний день месяца (dayOfMonth = -1)", () => {
    const r = rule({ frequency: "monthly", dayOfMonth: -1 });
    expect(nextOccurrence(r, "2026-04-30")).toBe("2026-05-31");
    expect(nextOccurrence(r, "2026-02-28")).toBe("2026-03-31");
  });

  it("yearly: та же MM-DD через год", () => {
    const r = rule({ frequency: "yearly" });
    expect(nextOccurrence(r, "2026-05-10")).toBe("2027-05-10");
  });
});

describe("dueDates (обработка пропусков, семантика v1.4.0)", () => {
  it("ни разу не применённое правило: [startDate .. today]", () => {
    const r = rule({ frequency: "daily", startDate: "2026-03-28" });
    expect(dueDates(r, "2026-03-30")).toEqual(["2026-03-28", "2026-03-29", "2026-03-30"]);
  });

  it("с lastAppliedDate: даты строго после применённой", () => {
    const r = rule({ frequency: "daily", startDate: "2026-03-01", lastAppliedDate: "2026-03-29" });
    expect(dueDates(r, "2026-03-30")).toEqual(["2026-03-30"]);
  });

  it("skippedDates пропускаются, но счётчик движется", () => {
    const r = rule({
      frequency: "daily",
      startDate: "2026-03-28",
      skippedDates: ["2026-03-29"],
    });
    expect(dueDates(r, "2026-03-30")).toEqual(["2026-03-28", "2026-03-30"]);
  });

  it("кап 200 (как в v1.4.0)", () => {
    const r = rule({ frequency: "daily", startDate: "2020-01-01" });
    expect(dueDates(r, "2026-12-21")).toHaveLength(200);
  });

  it("будущие даты не создаются", () => {
    const r = rule({ frequency: "monthly", dayOfMonth: 25, startDate: "2027-01-25" });
    expect(dueDates(r, "2026-12-21")).toEqual([]);
  });
});
