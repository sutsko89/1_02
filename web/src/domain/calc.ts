/**
 * Безопасный калькулятор сумм (T1.3.4). Парсер выражений с приоритетами
 * (recursive descent) для `+ − × ÷` и скобок — БЕЗ eval() / new Function().
 *
 * Вход: строка выражения, напр. "125+89*2" → 303; "2000/3" → 666,67;
 * "(1500+500)*2". Разделитель дробной части: "," или ".". Пробелы игнорируются.
 * Ошибки: деление на ноль, незакрытая скобка, неполное выражение, мусорные
 * символы — возвращается { ok: false, error }, ничего не бросается.
 */

export interface CalcResult {
  ok: boolean;
  /** Значение в мажорных единицах, округлённое до 2 знаков (round half up). */
  value?: number;
  error?: string;
}

type Token =
  | { kind: "num"; value: number }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenize(input: string): { tokens: Token[]; error?: string } {
  const tokens: Token[] = [];
  let i = 0;
  const src = input.replace(/\s+/g, "").replace(/×/g, "*").replace(/÷/g, "/");
  while (i < src.length) {
    const ch = src[i];
    if (ch >= "0" && ch <= "9") {
      let j = i + 1;
      let seenDot = false;
      while (j < src.length) {
        const c = src[j];
        if (c >= "0" && c <= "9") {
          j++;
        } else if ((c === "." || c === ",") && !seenDot) {
          seenDot = true;
          j++;
        } else break;
      }
      const raw = src.slice(i, j).replace(",", ".");
      const value = Number(raw);
      if (!Number.isFinite(value)) return { tokens, error: "Некорректное число" };
      tokens.push({ kind: "num", value });
      i = j;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    return { tokens, error: `Недопустимый символ: «${ch}»` };
  }
  return { tokens };
}

/** v2.1.0 (C20): максимальная вложенность скобок в выражении. */
const MAX_BRACKET_DEPTH = 32;

class Parser {
  private pos = 0;
  /** Текущая глубина скобок (против StackOverflow на гигантском вводе). */
  private depth = 0;
  constructor(private readonly tokens: Token[]) {}

  /** Полный разбор: число или строка с ошибкой (однопроходный). */
  evaluate(): number | string {
    const value = this.parseExpression();
    if (typeof value !== "number") return value;
    if (this.pos < this.tokens.length) return "Лишние символы в конце выражения";
    if (!Number.isFinite(value)) return "Результат не является числом";
    return value;
  }

  /** expr := term (('+' | '-') term)*  — унарный знак поддержан. */
  private parseExpression(): number | string {
    let left = this.parseTerm();
    if (typeof left !== "number") return left;
    while (this.pos < this.tokens.length) {
      const tok = this.tokens[this.pos];
      if (tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        this.pos++;
        const right = this.parseTerm();
        if (typeof right !== "number") return right;
        left = tok.value === "+" ? left + right : left - right;
      } else break;
    }
    return left;
  }

  /** term := factor (('*' | '/') factor)* */
  private parseTerm(): number | string {
    let left = this.parseFactor();
    if (typeof left !== "number") return left;
    while (this.pos < this.tokens.length) {
      const tok = this.tokens[this.pos];
      if (tok.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        this.pos++;
        const right = this.parseFactor();
        if (typeof right !== "number") return right;
        if (tok.value === "/") {
          if (right === 0) return "Деление на ноль";
          left = left / right;
        } else {
          left = left * right;
        }
      } else break;
    }
    return left;
  }

  /** factor := ('+' | '-') factor | number | '(' expr ')' */
  private parseFactor(): number | string {
    if (this.pos >= this.tokens.length) return "Неполное выражение";
    const tok = this.tokens[this.pos];
    if (tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      this.pos++;
      const value = this.parseFactor();
      if (typeof value !== "number") return value;
      return tok.value === "-" ? -value : value;
    }
    if (tok.kind === "num") {
      this.pos++;
      return tok.value;
    }
    if (tok.kind === "lparen") {
      this.pos++;
      this.depth++;
      if (this.depth > MAX_BRACKET_DEPTH) {
        return "Слишком много вложенных скобок";
      }
      const value = this.parseExpression();
      if (typeof value !== "number") return value;
      if (this.pos >= this.tokens.length || this.tokens[this.pos].kind !== "rparen") {
        return "Незакрытая скобка";
      }
      this.pos++;
      this.depth--;
      return value;
    }
    return "Неполное выражение";
  }
}

/** Округление до 2 знаков (round half up) без накопления ошибки float. */
export function roundMajor(value: number): number {
  // "1.005e2" = 100.5 (точно), Math.round → 101 → 1.01. Умножение 1.005*100
  // даёт 100.49999999999999 и ошибочно округлилось бы вниз.
  const scaled = Number(`${value}e2`);
  return (Number.isFinite(scaled) ? Math.round(scaled) : Math.round(value * 100)) / 100;
}

/**
 * Вычисление выражения. Примеры:
 *  evaluateExpression("125+89*2") → { ok: true, value: 303 }
 *  evaluateExpression("10/0")     → { ok: false, error: "Деление на ноль" }
 *  evaluateExpression("5+")       → { ok: false, error: "Неполное выражение" }
 */
export function evaluateExpression(input: string): CalcResult {
  const raw = (input ?? "").trim();
  if (raw === "") return { ok: false, error: "Введите сумму" };
  const { tokens, error } = tokenize(raw);
  if (error) return { ok: false, error };
  if (tokens.length === 0) return { ok: false, error: "Введите сумму" };
  const parser = new Parser(tokens);
  const value = parser.evaluate();
  if (typeof value !== "number") return { ok: false, error: value };
  return { ok: true, value: roundMajor(value) };
}
