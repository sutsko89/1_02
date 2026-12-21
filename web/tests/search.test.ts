/** T1.6 DoD: кириллический поиск, % и _ буквально, поиск по сумме, дебаунс. */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { debounceSearch, matchesSearch, normalizeRu } from "@/domain/search";

const fields = {
  description: "МОЛоко и Мёд",
  categoryName: "Продукты",
  accountName: "💳 Тинькофф",
  accountToName: "",
  tagNames: ["отпуск"],
  date: "2026-12-20",
  amountMajor: 1500.5,
};

describe("matchesSearch (T1.6.4)", () => {
  it("'молоко', 'МОЛОКО', 'мол' находят 'МОЛоко'", () => {
    expect(matchesSearch(fields, "молоко")).toBe(true);
    expect(matchesSearch(fields, "МОЛОКО")).toBe(true);
    expect(matchesSearch(fields, "мол")).toBe(true);
  });

  it("ё/е нормализация: 'мед' находит 'Мёд'", () => {
    expect(normalizeRu("Мёд")).toBe("мед");
    expect(matchesSearch(fields, "мед")).toBe(true);
  });

  it("поиск по категории, счёту и тегам", () => {
    expect(matchesSearch(fields, "продукты")).toBe(true);
    expect(matchesSearch(fields, "тинькофф")).toBe(true);
    expect(matchesSearch(fields, "#отпуск")).toBe(true);
    expect(matchesSearch(fields, "отп")).toBe(true);
  });

  it("поиск по сумме: '1500' и '1500,50'", () => {
    expect(matchesSearch(fields, "1500")).toBe(true);
    expect(matchesSearch(fields, "1500,50")).toBe(true);
    expect(matchesSearch(fields, "1501")).toBe(false);
  });

  it("'%' и '_' — обычные символы (не LIKE-паттерны)", () => {
    expect(matchesSearch(fields, "%")).toBe(false);
    expect(matchesSearch(fields, "_")).toBe(false);
    const pct = { ...fields, description: "скидка 50%" };
    expect(matchesSearch(pct, "%")).toBe(true);
    const underscore = { ...fields, description: "nend_mark" };
    expect(matchesSearch(underscore, "_")).toBe(true);
  });

  it("пустой запрос — совпадение со всем", () => {
    expect(matchesSearch(fields, "")).toBe(true);
    expect(matchesSearch(fields, "   ")).toBe(true);
  });

  it("нет совпадения", () => {
    expect(matchesSearch(fields, "апельсин")).toBe(false);
  });
});

describe("debounceSearch (150 мс)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("вызывается один раз после паузы", () => {
    const cb = vi.fn();
    const d = debounceSearch(cb, 150);
    d.push("а");
    vi.advanceTimersByTime(50);
    d.push("аб");
    vi.advanceTimersByTime(50);
    d.push("абв");
    vi.advanceTimersByTime(149);
    expect(cb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(cb).toHaveBeenCalledWith("абв");
  });

  it("cancel отменяет вызов", () => {
    const cb = vi.fn();
    const d = debounceSearch(cb, 150);
    d.push("x");
    d.cancel();
    vi.advanceTimersByTime(300);
    expect(cb).not.toHaveBeenCalled();
  });
});
