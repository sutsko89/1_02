/**
 * Чистый модуль денег (T0.5.2). Ни одного parseFloat для сложения/вычитания
 * балансов: разбор строки в минорные единицы выполняется вручную.
 */

export const DEFAULT_DECIMALS = 2;

/** Валюты v1.4.0 (сохранены для обратной совместимости UI). */
export const CURRENCIES: ReadonlyArray<{ code: string; symbol: string; label: string }> = [
  { code: "RUB", symbol: "₽", label: "Российский рубль" },
  { code: "USD", symbol: "$", label: "Доллар США" },
  { code: "EUR", symbol: "€", label: "Евро" },
  { code: "BYN", symbol: "Br", label: "Белорусский рубль" },
  { code: "KZT", symbol: "₸", label: "Тенге" },
  { code: "UAH", symbol: "₴", label: "Гривна" },
  { code: "GBP", symbol: "£", label: "Фунт стерлингов" },
  { code: "CNY", symbol: "¥", label: "Юань" },
  { code: "JPY", symbol: "¥", label: "Иена" },
  { code: "TRY", symbol: "₺", label: "Турецкая лира" },
];

const SYMBOL_BY_CODE = new Map(CURRENCIES.map((c) => [c.code, c.symbol]));

export function currencySymbol(code: string): string {
  return SYMBOL_BY_CODE.get(code) ?? "";
}

function pow10(decimals: number): number {
  let p = 1;
  for (let i = 0; i < decimals; i++) p *= 10;
  return p;
}

/**
 * toMinor(inputStr, decimals = 2): "150,50" → 15050; "-12.5" → -1250.
 * Лишние знаки дробной части не обрезаются, а округляются (round half up):
 * "100.999" → 10100, "0.005" → 1 (при decimals=2).
 */
export function toMinor(inputStr: string, decimals: number = DEFAULT_DECIMALS): number {
  const raw = (inputStr ?? "").replace(/\u00a0/g, "").replace(/\s/g, "").replace(",", ".");
  if (raw === "" || raw === "-" || raw === "." || raw === "-.") return 0;
  const m = /^(-)?(\d+)?(?:\.(\d+))?$/.exec(raw);
  if (!m) throw new Error(`Некорректная сумма: ${inputStr}`);
  const sign = m[1] ? -1 : 1;
  const intPart = m[2] ?? "0";
  const fracRaw = m[3] ?? "";
  let minor = Number(intPart) * pow10(decimals);
  if (fracRaw.length <= decimals) {
    minor += Number(fracRaw.padEnd(decimals, "0"));
  } else {
    // Округление round half up: первая отбрасываемая цифра ≥ 5 → +1 минорная единица.
    minor += Number(fracRaw.slice(0, decimals)) + (Number(fracRaw[decimals]) >= 5 ? 1 : 0);
  }
  return sign * minor;
}

/** fromMinor(minor): 15050 → 150.5 (только для отображения, не для расчётов). */
export function fromMinor(minor: number, decimals: number = DEFAULT_DECIMALS): number {
  return minor / pow10(decimals);
}

/** Форматирование для UI (реплика v1.4.0: ru-RU, 0–2 знака, символ валюты). */
export function formatMoney(minor: number, currency: string, locale = "ru-RU"): string {
  const major = fromMinor(minor);
  const num = major.toLocaleString(locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  });
  const symbol = currencySymbol(currency);
  return symbol ? `${num} ${symbol}` : `${num} ${currency}`;
}

export function addMinor(a: number, b: number): number {
  return a + b;
}

export function subMinor(a: number, b: number): number {
  return a - b;
}
