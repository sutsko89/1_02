/**
 * CSV v1.4.0: "Дата;Тип;Категория;Сумма;Валюта;Счёт;Комментарий".
 * BOM + CRLF, экранирование кавычек/разделителей. Импорт: автоопределение
 * разделителя, создание отсутствующих категорий, переводы — только через
 * JSON-бэкап (как в v1.4.0).
 */
import { EnrichedTx, TxInput, listCategories, listAccounts, saveManyTransactions, saveCategory, addImportBatch } from "@/db/repo";
import { toMinor } from "./money";

const CSV_HEADER = "Дата;Тип;Категория;Сумма;Валюта;Счёт;Комментарий";

function csvField(value: string): string {
  return /[;"\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function parseCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === sep) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

export function buildCsv(rows: EnrichedTx[]): string {
  const lines = [CSV_HEADER];
  for (const t of rows) {
    const type = t.type === "income" ? "Доход" : t.type === "expense" ? "Расход" : "Перевод";
    const category = t.type === "transfer" ? "" : t.categoryName || "";
    const account = t.accountName.replace(/^[^ ]+ /, "");
    const amount = (t.amountMinor / 100).toFixed(2);
    const currency = t.currency || "RUB";
    const description = t.description.replace(/"/g, '""');
    lines.push(
      [t.date, type, category, amount, currency, account, description].map(csvField).join(";"),
    );
  }
  return "\uFEFF" + lines.join("\r\n");
}

export interface CsvImportResult {
  imported: number;
  skipped: number;
  categoriesCreated: number;
  errors: string[];
}

export async function importCsv(text: string, defaultAccountId: string): Promise<CsvImportResult> {
  const result: CsvImportResult = { imported: 0, skipped: 0, categoriesCreated: 0, errors: [] };
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    result.errors.push("Файл пуст или содержит только заголовок");
    return result;
  }
  const sep = (lines[0].match(/;/g)?.length ?? 0) >= (lines[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const headers = parseCsvLine(lines[0], sep).map((h) => h.trim().toLowerCase());
  const col = {
    date: headers.findIndex((h) => h.includes("дата")),
    type: headers.findIndex((h) => h.includes("тип")),
    category: headers.findIndex((h) => h.includes("категор")),
    amount: headers.findIndex((h) => h.includes("сумма")),
    currency: headers.findIndex((h) => h.includes("валют")),
    account: headers.findIndex((h) => h.includes("счёт") || h.includes("счет")),
    desc: headers.findIndex((h) => h.includes("комментар")),
  };
  if (col.date < 0 || col.type < 0 || col.amount < 0) {
    result.errors.push("Не найдены обязательные колонки: Дата, Тип, Сумма");
    return result;
  }

  const categories = await listCategories({ activeOnly: false });
  const catIndex = new Map(categories.map((c) => [c.name.toLowerCase(), { id: c.id, type: c.type }]));
  const accounts = await listAccounts();
  const accIndex = new Map(accounts.map((a) => [a.name.toLowerCase(), a.id]));

  const pending: TxInput[] = [];
  for (let i = 1; i < lines.length; i++) {
    try {
      const cells = parseCsvLine(lines[i], sep);
      const date = (cells[col.date] ?? "").trim();
      const rawType = (cells[col.type] ?? "").trim().toLowerCase();
      const rawCategory = col.category >= 0 ? (cells[col.category] ?? "").trim() : "";
      const rawAmount = (cells[col.amount] ?? "").trim().replace(/\s/g, "").replace(",", ".");
      const rawCurrency = (col.currency >= 0 ? (cells[col.currency] ?? "RUB") : "RUB").trim().toUpperCase();
      const description = col.desc >= 0 ? (cells[col.desc] ?? "").trim() : "";

      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        result.skipped++;
        result.errors.push(`Строка ${i + 1}: некорректная дата «${date}»`);
        continue;
      }
      let amountMinor: number;
      try {
        amountMinor = toMinor(rawAmount);
      } catch {
        amountMinor = 0;
      }
      if (amountMinor <= 0) {
        result.skipped++;
        result.errors.push(`Строка ${i + 1}: некорректная сумма «${rawAmount}»`);
        continue;
      }
      let type: "income" | "expense";
      if (rawType.startsWith("доход")) type = "income";
      else if (rawType.startsWith("расход")) type = "expense";
      else if (rawType.startsWith("перевод")) {
        result.skipped++;
        result.errors.push(`Строка ${i + 1}: переводы импортируются только через JSON-бэкап`);
        continue;
      } else {
        result.skipped++;
        result.errors.push(`Строка ${i + 1}: неизвестный тип «${rawType}»`);
        continue;
      }

      let categoryId: string | null = null;
      if (rawCategory) {
        const key = rawCategory.toLowerCase();
        const found = catIndex.get(key);
        if (found && found.type === type) categoryId = found.id;
        else {
          const created = await saveCategory({ name: rawCategory, type, isArchived: false });
          catIndex.set(key, { id: created.id, type });
          result.categoriesCreated++;
          categoryId = created.id;
        }
      } else {
        const fallbackName = type === "income" ? "Прочие доходы" : "Прочие расходы";
        categoryId = catIndex.get(fallbackName)?.id ?? null;
      }

      const accountName = col.account >= 0 ? (cells[col.account] ?? "").trim().toLowerCase() : "";
      // v2: accountId строго обязателен — нераспознанный счёт получает счёт по умолчанию.
      const accountId = (accountName && accIndex.get(accountName)) || defaultAccountId;

      pending.push({
        type,
        amountMinor,
        currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : "RUB",
        accountId,
        categoryId,
        date,
        description,
      });
      result.imported++;
    } catch (e) {
      result.skipped++;
      result.errors.push(`Строка ${i + 1}: ${e instanceof Error ? e.message : "ошибка разбора"}`);
    }
  }

  if (pending.length > 0) {
    await saveManyTransactions(pending);
    await addImportBatch("import.csv", defaultAccountId, pending.length);
  }
  return result;
}
