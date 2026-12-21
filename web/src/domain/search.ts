/**
 * Кириллический поиск (T1.6.4). Реплики ТЗ:
 *  - нормализация: .toLocaleLowerCase("ru-RU") + ё→е;
 *  - поиск по описанию, категории, тегам, счёту (включая счёт зачисления)
 *    и сумме ("1500", "1500,50");
 *  - символы "%" и "_" трактуются БУКВАЛЬНО (обычное includes, не LIKE-паттерн);
 *  - дебаунс ввода (150 мс) — на стороне UI (useDeferredSearch).
 */

export function normalizeRu(value: string): string {
  return (value ?? "")
    .toLocaleLowerCase("ru-RU")
    .replaceAll("ё", "е");
}

export interface SearchFields {
  description: string;
  categoryName: string;
  accountName: string;
  accountToName?: string;
  tagNames?: string[];
  date: string;
  /** Сумма в мажорных единицах (amountMinor / 100) — для поиска "1500", "1500,50". */
  amountMajor: number;
}

/** Варианты записи суммы для сопоставления запроса: 150000 → "1500" | "1500,00" | "1500.00". */
export function amountVariants(amountMajor: number): string[] {
  const fixed = amountMajor.toFixed(2);
  const short = Number.isInteger(amountMajor) ? String(amountMajor) : fixed.replace(/0$/, "");
  return [String(amountMajor), fixed, short, fixed.replace(".", ",")];
}

export function matchesSearch(fields: SearchFields, rawQuery: string): boolean {
  // Ведущие '#' в запросе игнорируются: поиск по тегу «#отпуск» = «отпуск».
  const q = normalizeRu(rawQuery).trim().replace(/^#+/, "");
  if (q === "") return true;
  const hay = [
    fields.description,
    fields.categoryName,
    fields.accountName,
    fields.accountToName ?? "",
    ...(fields.tagNames ?? []),
    fields.date,
    ...amountVariants(fields.amountMajor),
  ].map(normalizeRu);
  return hay.some((h) => h.includes(q));
}

/** Дебаунс поиска (150 мс, T1.6.4). Возвращает функцию отмены. */
export function debounceSearch(
  callback: (query: string) => void,
  delayMs = 150,
): { push: (query: string) => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    push(query: string) {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        callback(query);
      }, delayMs);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
