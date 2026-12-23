/** T1.7.1 DoD: экспорт CSV с formula injection guard, BOM, CRLF, новые колонки. */
import { beforeEach, describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { buildCsv, csvGuardText, importCsv } from "@/domain/csv";
import { STORE, ensureMigrated, getAll, openDb, type Transaction } from "@/db/db";
import { listTransactions, saveAccount, saveCategory, saveFamilySettings, setDb, setRepoContext } from "@/db/repo";
import type { EnrichedTx } from "@/db/repo";

function row(patch: Partial<EnrichedTx> = {}): EnrichedTx {
  return {
    id: "tx-1",
    type: "expense",
    amountMinor: 125000,
    currency: "RUB",
    baseCurrencyCode: "RUB",
    exchangeRateToBase: 1,
    accountId: "acc-1",
    toAccountId: null,
    toAmountMinor: null,
    feeMinor: 0,
    categoryId: "cat-1",
    date: "2026-12-20",
    description: "Продукты на неделю",
    tagIds: ["tag-1"],
    recurringRuleId: null,
    debtId: null,
    debtAction: null,
    importBatchId: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    receiptId: null,
    updatedAt: "2026-12-20T10:00:00.000Z",
    deletedAt: null,
    deviceId: "dev",
    authorId: "member-1",
    categoryName: "Продукты",
    accountName: "💳 Тинькофф",
    accountToName: "",
    tagNames: ["продукты"],
    authorName: "Муж",
    ...patch,
  } as EnrichedTx;
}

describe("csvGuardText (formula injection)", () => {
  it("DoD: '=cmd|' /C calc'!A0 → ''=cmd|' /C calc'!A0", () => {
    expect(csvGuardText("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
  });
  it("ведущие +, -, @, таб и CR экранируются", () => {
    expect(csvGuardText("+18001112345")).toBe("'+18001112345");
    expect(csvGuardText("-cmd")).toBe("'-cmd");
    expect(csvGuardText("@import")).toBe("'@import");
    expect(csvGuardText("\tpwn")).toBe("'\tpwn");
    expect(csvGuardText("обычный текст")).toBe("обычный текст");
  });
});

describe("buildCsv (T1.7.1)", () => {
  it("заголовок с новыми колонками + BOM + CRLF", () => {
    const csv = buildCsv([row()]);
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv.replace(/^\uFEFF/, "").split("\r\n")[0]).toBe(
      "Дата;Тип;Счёт;Счёт зачисления;Категория;Теги;Сумма;Комиссия;Валюта;Базовая валюта;Курс;Автор;Комментарий",
    );
  });

  it("строка расхода: иконка счёта срезана, теги с #, суммы с 2 знаками", () => {
    const csv = buildCsv([row()]);
    const line = csv.replace(/^\uFEFF/, "").split("\r\n")[1];
    expect(line).toBe("2026-12-20;Расход;Тинькофф;;Продукты;#продукты;1250.00;0.00;RUB;RUB;1;Муж;Продукты на неделю");
  });

  it("перевод с комиссией: счёт зачисления и комиссия выгружаются", () => {
    const csv = buildCsv([
      row({
        type: "transfer",
        categoryId: null,
        categoryName: "",
        toAccountId: "acc-2",
        accountToName: "💵 Наличные",
        amountMinor: 1000000,
        feeMinor: 5000,
      }),
    ]);
    const cells = csv.replace(/^\uFEFF/, "").split("\r\n")[1].split(";");
    expect(cells[1]).toBe("Перевод");
    expect(cells[2]).toBe("Тинькофф");
    expect(cells[3]).toBe("Наличные");
    expect(cells[6]).toBe("10000.00");
    expect(cells[7]).toBe("50.00");
  });

  it("инъекция в комментарии экранируется в выводе", () => {
    const csv = buildCsv([row({ description: "=cmd|' /C calc'!A0" })]);
    expect(csv).toContain("'=cmd|' /C calc'!A0");
  });

  it("кавычки/разделитель в поле — RFC 4180", () => {
    const csv = buildCsv([row({ description: 'Коммент; с "кавычками"' })]);
    expect(csv).toContain('"Коммент; с ""кавычками"""');
  });

  it("кросс-валютная операция: базовая валюта и курс", () => {
    const csv = buildCsv([
      row({ currency: "USD", baseCurrencyCode: "RUB", exchangeRateToBase: 92.65, amountMinor: 5000 }),
    ]);
    const cells = csv.replace(/^\uFEFF/, "").split("\r\n")[1].split(";");
    expect(cells[8]).toBe("USD");
    expect(cells[9]).toBe("RUB");
    expect(cells[10]).toBe("92.65");
    expect(cells[6]).toBe("50.00");
  });
});

// ---------------------------------------------------------------------------
// v2.1.0 (C19): импорт по RFC 4180, регистронезависимый fallback, baseCurrency
// ---------------------------------------------------------------------------

describe("importCsv (C19)", () => {
  beforeEach(async () => {
    (globalThis as { indexedDB: unknown }).indexedDB = new IDBFactory();
    const db = await openDb();
    setDb(db);
    await ensureMigrated(db, { platform: "web" });
    setRepoContext({ deviceId: "dev-test", authorId: "member-test", baseCurrency: "RUB" });
    await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    await saveCategory({ name: "Продукты", type: "expense", icon: "P", color: "#F9A825" });
  });

  const HEADER = "Дата;Тип;Счёт;Категория;Сумма;Комментарий";

  it("C19: кавыченное поле с переводом строки не ломает записи (RFC 4180)", async () => {
    const csv = [
      HEADER,
      "2026-06-01;Расход;Карта;Продукты;100,50;\"Первая строка\nвторая строка\"",
      "2026-06-02;Расход;Карта;Продукты;50,00;Обычный",
    ].join("\n");
    const res = await importCsv(csv, "");
    expect(res.imported).toBe(2);
    expect(res.errors).toEqual([]);
    const txs = (await listTransactions({})).sort((a, b) => a.date.localeCompare(b.date));
    expect(txs).toHaveLength(2);
    expect(txs[0].date).toBe("2026-06-01");
    expect(txs[0].description).toBe("Первая строка\nвторая строка");
    expect(txs[1].description).toBe("Обычный");
  });

  it("C19: fallback-категория находится регистронезависимо", async () => {
    // Суть фикса: дефолтная «Прочие расходы» в точном регистре удалена,
    // осталась ТОЛЬКО строчная «прочие расходы» — операция без категории
    // обязана получить её (раньше точный регистр не находился → categoryId=null).
    const { deleteCategory, listCategories } = await import("@/db/repo");
    for (const c of await listCategories({ activeOnly: false })) {
      if (c.name.toLowerCase() === "прочие расходы") await deleteCategory(c.id);
    }
    const lowercase = await saveCategory({ name: "прочие расходы", type: "expense", icon: "O", color: "#999999" });
    const res = await importCsv(`${HEADER}\n2026-06-03;Расход;Карта;;30,00;без категории`, "");
    expect(res.imported).toBe(1);
    const txs = await listTransactions({});
    expect(txs).toHaveLength(1);
    expect(txs[0].categoryId).toBe(lowercase.id);
  });

  it("C19: валюта по умолчанию — baseCurrency семьи (не RUB)", async () => {
    await saveFamilySettings({ baseCurrency: "KZT" });
    const res = await importCsv(`${HEADER}\n2026-06-04;Расход;Карта;Продукты;10,00;`, "");
    expect(res.imported).toBe(1);
    const txs = await getAll<Transaction>(db0(), STORE.transactions);
    expect(txs).toHaveLength(1);
    expect(txs[0].currency).toBe("KZT");
  });
});

function db0(): IDBDatabase {
  const db = globalThis.__kaznacheiDb as IDBDatabase | undefined;
  if (!db) throw new Error("БД не открыта");
  return db;
}
