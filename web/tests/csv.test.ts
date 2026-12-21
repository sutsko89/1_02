/** T1.7.1 DoD: экспорт CSV с formula injection guard, BOM, CRLF, новые колонки. */
import { describe, expect, it } from "vitest";
import { buildCsv, csvGuardText } from "@/domain/csv";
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
