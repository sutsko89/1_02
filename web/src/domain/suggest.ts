/**
 * Локальная автоподсказка категории по словам комментария (T1.3.3).
 * Источник: последние 500 операций (до 500 — по ТЗ). Слова нормализуются
 * так же, как в поиске (lowercase ru-RU, ё→е), длиной >= 3 символов.
 */
import { normalizeRu } from "./search";

export interface SuggestTx {
  description: string;
  categoryId: string | null;
  deletedAt: string | null;
}

export interface SuggestCategory {
  id: string;
  name: string;
}

/**
 * Предлагает категорию: частота слов из описаний прошлых операций, попавших
 * в ту же категорию. Возвращает null, если совпадений нет.
 *
 * v1.5.1: контракт приведён к одному виду — recentTxs упорядочены ОТ НОВЫХ
 * К СТАРЫМ (index 0 — самая свежая, как возвращает listTransactions());
 * раньше комментарий обещал «новые в конце массива», формула давала больший
 * вес именно последним элементам (самым старым), а при > 500 операциях
 * в окно попадали СТАРЫЕ 500, свежие игнорировались.
 */
export function suggestCategory(
  description: string,
  recentTxs: readonly SuggestTx[],
  categories: readonly SuggestCategory[],
): SuggestCategory | null {
  const words = tokenizeDescription(description);
  if (words.length === 0) return null;
  const known = new Map(categories.map((c) => [c.id, c]));
  const scores = new Map<string, number>();
  const limit = Math.min(recentTxs.length, 500);
  for (let i = 0; i < limit; i++) {
    const t = recentTxs[i];
    if (t.deletedAt || !t.categoryId || !known.has(t.categoryId)) continue;
    const txWords = tokenizeDescription(t.description);
    const hit = words.some((w) => txWords.includes(w));
    if (!hit) continue;
    // Чем свежее операция, тем выше вес: свежайшая (i = 0) ≈ 2.0,
    // граница окна 500 ≈ 1.0.
    scores.set(t.categoryId, (scores.get(t.categoryId) ?? 0) + 1 + (limit - i) / limit);
  }
  let bestId: string | null = null;
  let bestScore = 0;
  for (const [id, score] of scores) {
    if (score > bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  return bestId ? known.get(bestId) ?? null : null;
}

export function tokenizeDescription(description: string): string[] {
  return normalizeRu(description)
    .split(/[^a-zа-я0-9]+/i)
    .filter((w) => w.length >= 3);
}
