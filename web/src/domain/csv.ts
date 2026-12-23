/**
 * CSV (T1.7). Экспорт v1.5: UTF-8 BOM, разделитель «;», RFC 4180 и защита от
 * formula injection (ведущие `=`, `+`, `-`, `@`, `\t`, `\r` в ТЕКСТОВЫХ полях
 * предваряются `'`). Числовые поля (Сумма/Комиссия/Курс) и даты экранирования
 * не требуют — Excel/Numbers/Google Sheets трактуют их как числа/даты, а не
 * формулы (отрицательная сумма «-50.00» — легитимное число).
 *
 * Колонки (T1.7.1):
 *   Дата;Тип;Счёт;Счёт зачисления;Категория;Теги;Сумма;Комиссия;Валюта;
 *   Базовая валюта;Курс;Автор;Комментарий
 *
 * Импорт: автоопределение разделителя, создание отсутствующих категорий,
 * переводы — только через JSON-бэкап (как в v1.4.0).
 *
 * v2.1.0 (C19): импорт по RFC 4180 — поле в кавычках может содержать
 * ПЕРЕВОДЫ СТРОК (многострочный комментарий раньше ломал строки на части);
 * fallback-категория ищется РЕГИСТРОНЕЗАВИСИМО; валюта по умолчанию —
 * baseCurrency семьи, а не жёсткий "RUB".
 */
import { EnrichedTx, TxInput, listCategories, listAccounts, saveManyTransactions, saveCategory, addImportBatch } from "@/db/repo";
import { loadFamilySettings } from "@/db/db";
import { toMinor } from "./money";

const CSV_HEADER =
  "Дата;Тип;Счёт;Счёт зачисления;Категория;Теги;Сумма;Комиссия;Валюта;Базовая валюта;Курс;Автор;Комментарий";

/** RFC 4180: кавычки/разделители/переносы — в кавычках с удвоением. */
function csvField(value: string): string {
  return /[;"\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/**
 * Защита от CSV-инъекции (T1.7.1, DoD: `=cmd|' /C calc'!A0` выгружается как
 * `'=cmd|' /C calc'!A0`). Применяется ТОЛЬКО к текстовым полям.
 */
export function csvGuardText(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/**
 * v2.1.0 (C19): RFC 4180 — разбор ВЕСЬ текст в записи: кавыченное поле может
 * содержать разделители, кавычки (удвоение) и переводы строк, не ломая
 * запись. Пустые записи (только пробелы) отбрасываются.
 */
function parseCsvRecords(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let inQuotes = false;
  const pushField = () => {
    row.push(cur);
    cur = "";
  };
  const endRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === sep) pushField();
    else if (ch === "\n") endRow();
    else if (ch === "\r") continue; // \r\n → \n
    else cur += ch;
  }
  if (cur.length > 0 || row.length > 0) endRow();
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function stripLabel(label: string): string {
  // «💳 Тинькофф» → «Тинькофф» (иконка эмодзи в начале).
  return label.replace(/^[^\p{L}\p{N}]+/u, "").trim();
}

export function buildCsv(rows: EnrichedTx[]): string {
  const lines = [CSV_HEADER];
  for (const t of rows) {
    const type = t.type === "income" ? "Доход" : t.type === "expense" ? "Расход" : "Перевод";
    const category = t.type === "transfer" ? "" : csvGuardText(t.categoryName || "");
    const tags = csvGuardText(t.tagNames.map((n) => `#${n}`).join(" "));
    const account = csvGuardText(stripLabel(t.accountName));
    const accountTo = t.type === "transfer" ? csvGuardText(stripLabel(t.accountToName)) : "";
    const amount = (t.amountMinor / 100).toFixed(2);
    const fee = ((t.feeMinor || 0) / 100).toFixed(2);
    const currency = t.currency || "RUB";
    const baseCurrency = t.baseCurrencyCode || currency;
    const rate = String(t.exchangeRateToBase ?? 1);
    const author = csvGuardText(t.authorName || t.authorId);
    const description = csvGuardText(t.description);
    lines.push(
      [
        t.date,
        csvField(type),
        csvField(account),
        csvField(accountTo),
        csvField(category),
        csvField(tags),
        amount,
        fee,
        currency,
        baseCurrency,
        rate,
        csvField(author),
        csvField(description),
      ].join(";"),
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
  const text0 = text.replace(/^\uFEFF/, "");
  // v2.1.0 (C19): валюта по умолчанию — baseCurrency семьи (не "RUB").
  let defaultCurrency = "RUB";
  try {
    const db = globalThis.__kaznacheiDb as IDBDatabase | undefined;
    if (db) {
      const fs = await loadFamilySettings(db);
      if (fs?.baseCurrency && /^[A-Za-z]{3}$/.test(fs.baseCurrency.trim())) {
        defaultCurrency = fs.baseCurrency.trim().toUpperCase();
      }
    }
  } catch {
    // БД недоступна (тесты) — остаётся RUB
  }
  const firstLine = text0.split(/\r?\n/, 1)[0] ?? "";
  const sep = (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  // v2.1.0 (C19): записи по RFC 4180 — кавычки могут содержать переводы строк.
  const records = parseCsvRecords(text0, sep);
  if (records.length < 2) {
    result.errors.push("Файл пуст или содержит только заголовок");
    return result;
  }
  const headers = records[0].map((h) => h.trim().toLowerCase());
  const col = {
    date: headers.findIndex((h) => h.includes("дата")),
    type: headers.findIndex((h) => h.includes("тип")),
    category: headers.findIndex((h) => h.includes("категор")),
    amount: headers.findIndex((h) => h === "сумма" || h.includes("сумма")),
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
  for (let i = 1; i < records.length; i++) {
    try {
      const cells = records[i];
      const date = (cells[col.date] ?? "").trim();
      const rawType = (cells[col.type] ?? "").trim().toLowerCase();
      const rawCategory = col.category >= 0 ? (cells[col.category] ?? "").trim() : "";
      const rawAmount = (cells[col.amount] ?? "").trim().replace(/\s/g, "").replace(",", ".");
      const rawCurrency = (col.currency >= 0 ? (cells[col.currency] ?? defaultCurrency) : defaultCurrency).trim().toUpperCase();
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
        // v2.1.0 (C19): fallback-категория ищется РЕГИСТРОНЕЗАВИСИМО — раньше
        // «прочие доходы» (строчными) не находила «Прочие доходы» из дефолтов.
        const fallbackName = type === "income" ? "Прочие доходы" : "Прочие расходы";
        categoryId = catIndex.get(fallbackName.toLowerCase())?.id ?? null;
      }

      const accountName = col.account >= 0 ? (cells[col.account] ?? "").trim().toLowerCase() : "";
      // v2: accountId строго обязателен — нераспознанный счёт получает счёт по умолчанию.
      const accountId = (accountName && accIndex.get(accountName)) || defaultAccountId;

      pending.push({
        type,
        amountMinor,
        currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : defaultCurrency,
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
