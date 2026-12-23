/** v2.1.0 (C20): validateDate — календарная валидация (не только формат). */
import { describe, expect, it } from "vitest";
import { validateDate } from "@/domain/format";

describe("validateDate (C20)", () => {
  it("корректные даты проходят", () => {
    expect(validateDate("2026-02-28")).toBeNull();
    expect(validateDate("2028-02-29")).toBeNull(); // високосный год
    expect(validateDate("2026-12-31")).toBeNull();
  });

  it("несуществующие календарные даты отклоняются (Date нормализует их молча)", () => {
    // Раньше new Date("2026-02-31") нормализовалось в 2026-03-03 без NaN —
    // 31 февраля принимался как валидная дата.
    expect(validateDate("2026-02-31")).toContain("Некорректная дата");
    expect(validateDate("2025-02-29")).toContain("Некорректная дата"); // не високосный
    expect(validateDate("2026-04-31")).toContain("Некорректная дата");
    expect(validateDate("2026-13-01")).toContain("Некорректная дата");
    expect(validateDate("2026-00-10")).toContain("Некорректная дата");
  });

  it("формат по-прежнему проверяется", () => {
    expect(validateDate("")).toContain("непустой");
    expect(validateDate("20-12-31")).toContain("YYYY-MM-DD");
    expect(validateDate("2026/12/31")).toContain("YYYY-MM-DD");
  });
});
