/** T1.3 DoD: безопасный парсер выражений без eval/new Function. */
import { describe, expect, it } from "vitest";
import { evaluateExpression } from "@/domain/calc";

describe("evaluateExpression", () => {
  it("приоритет операций: 125+89*2 → 303", () => {
    expect(evaluateExpression("125+89*2")).toEqual({ ok: true, value: 303 });
  });

  it("скобки", () => {
    expect(evaluateExpression("(125+89)*2")).toEqual({ ok: true, value: 428 });
  });

  it("запятая как десятичный разделитель", () => {
    expect(evaluateExpression("150,50+100")).toEqual({ ok: true, value: 250.5 });
  });

  it("× и ÷ как знаки операций", () => {
    expect(evaluateExpression("12×5÷2")).toEqual({ ok: true, value: 30 });
  });

  it("унарный минус", () => {
    expect(evaluateExpression("-50+120")).toEqual({ ok: true, value: 70 });
  });

  it("округление до копеек (round half up)", () => {
    expect(evaluateExpression("2000/3")).toEqual({ ok: true, value: 666.67 });
  });

  it("деление на ноль — ошибка, без падения", () => {
    const r = evaluateExpression("10/0");
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Деление на ноль");
  });

  it("неполное выражение — ошибка", () => {
    expect(evaluateExpression("5+").ok).toBe(false);
    expect(evaluateExpression("(5+3").error).toBe("Незакрытая скобка");
  });

  it("мусорные символы отклоняются (eval-инъекция невозможна)", () => {
    expect(evaluateExpression("alert(1)").ok).toBe(false);
    expect(evaluateExpression("1+1); process.exit()").ok).toBe(false);
    expect(evaluateExpression("__proto__").ok).toBe(false);
  });

  it("пустая строка — ошибка", () => {
    expect(evaluateExpression("").ok).toBe(false);
    expect(evaluateExpression("   ").ok).toBe(false);
  });

  it("C20: глубокая вложенность скобок ограничена (без StackOverflow)", () => {
    // 32 уровня — работают; 33+ — понятная ошибка вместо падения.
    const ok32 = `${"(".repeat(32)}10${")".repeat(32)}`;
    expect(evaluateExpression(ok32)).toEqual({ ok: true, value: 10 });
    const tooDeep = `${"(".repeat(40)}10${")".repeat(40)}`;
    const r = evaluateExpression(tooDeep);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("Слишком много вложенных скобок");
  });
});
