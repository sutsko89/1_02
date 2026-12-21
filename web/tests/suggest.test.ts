/** T1.3.3: автоподсказка категории по словам комментария. */
import { describe, expect, it } from "vitest";
import { suggestCategory, tokenizeDescription } from "@/domain/suggest";

const categories = [
  { id: "cat-food", name: "Продукты" },
  { id: "cat-gas", name: "Заправка" },
];

const recentTxs = [
  { description: "Пятёрочка молоко хлеб", categoryId: "cat-food", deletedAt: null },
  { description: "Лукойл 95 бензин", categoryId: "cat-gas", deletedAt: null },
  { description: "Магнит продукты", categoryId: "cat-food", deletedAt: null },
  { description: "Удалённая", categoryId: "cat-food", deletedAt: "2026-01-01T00:00:00.000Z" },
];

describe("suggestCategory", () => {
  it("слова из описания указывают на категорию прошлых операций", () => {
    expect(suggestCategory("молоко и хлеб", recentTxs, categories)?.id).toBe("cat-food");
    expect(suggestCategory("бензин Лукойл", recentTxs, categories)?.id).toBe("cat-gas");
  });

  it("ё/е нормализация", () => {
    const txs = [{ description: "Мёд с пасеки", categoryId: "cat-food", deletedAt: null }];
    expect(suggestCategory("мед", txs, categories)?.id).toBe("cat-food");
  });

  it("без совпадений — null", () => {
    expect(suggestCategory("абсолютно новое", recentTxs, categories)).toBeNull();
    expect(suggestCategory("", recentTxs, categories)).toBeNull();
  });

  it("короткие слова (< 3 символов) игнорируются", () => {
    expect(tokenizeDescription("на за к")).toEqual([]);
  });

  it("частота учитывается: категория с большим числом совпадений побеждает", () => {
    const manyFood = [
      ...recentTxs,
      { description: "продукты снова", categoryId: "cat-food", deletedAt: null },
      { description: "продукты опять", categoryId: "cat-food", deletedAt: null },
    ];
    expect(suggestCategory("продукты", manyFood, categories)?.id).toBe("cat-food");
  });

  it("окно 500 берёт СВЕЖИЕ операции (массив newest-first, v1.5.1)", () => {
    // 500 свежих операций «Продукты» в начале массива (newest-first),
    // «бензин» — самая СТАРАЯ (index 500, за границей окна). Раньше окно
    // шло с конца массива и подсказка находила именно старый «бензин».
    const fresh = Array.from({ length: 500 }, (_, i) => ({
      description: `прочее траты номер ${i}`,
      categoryId: "cat-food",
      deletedAt: null,
    }));
    const txs = [
      ...fresh,
      { description: "Лукойл бензин", categoryId: "cat-gas", deletedAt: null },
    ];
    expect(suggestCategory("бензин", txs, categories)).toBeNull();
  });
});
