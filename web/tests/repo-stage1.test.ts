/** Этап 1 на уровне repo: валидации transfer (T1.1.5), теги (T1.2.4), архивация (T1.2.3), Undo/дублирование (T1.6), повторы (T1.4). */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { openDb, ensureMigrated, deleteDatabase, getAll, STORE } from "@/db/db";
import { localTodayIso } from "@/domain/format";
import type { Transaction } from "@/db/schema";
import {
  saveTransaction,
  listTransactions,
  deleteTransaction,
  restoreTransaction,
  duplicateTransactionToday,
  saveTag,
  listTags,
  deleteTag,
  saveCategory,
  listCategories,
  archiveCategory,
  deleteCategory,
  skipNextRecurring,
  applyRecurringNow,
  saveRecurringRule,
  listRecurringRules,
  collectDueRecurring,
  applyDueRecurring,
  upsertBudget,
  budgetsForMonth,
  setDb,
  setRepoContext,
} from "@/db/repo";

beforeEach(async () => {
  // Полная изоляция тестов: чистая БД на каждый тест.
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

async function setupAccountAndCategory(): Promise<{ accountId: string; secondAccountId: string; categoryId: string }> {
  const { saveAccount } = await import("@/db/repo");
  const account = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
  const account2 = await saveAccount({ name: "Наличные", type: "cash", currency: "RUB" });
  const category = await saveCategory({ name: "Продукты", type: "expense", icon: "Groceries", color: "#F9A825" });
  return { accountId: account.id, secondAccountId: account2.id, categoryId: category.id };
}

describe("T1.1.5 — валидации перевода", () => {
  it("перевод сохраняется с комиссией и суммой зачисления", async () => {
    const { accountId, secondAccountId } = await setupAccountAndCategory();
    const tx = await saveTransaction({
      type: "transfer",
      amountMinor: 1000000,
      currency: "RUB",
      accountId,
      toAccountId: secondAccountId,
      feeMinor: 5000,
      toAmountMinor: 1000000,
      categoryId: null,
      date: "2026-12-20",
      description: "Снятие наличных",
      exchangeRateToBase: 1,
    });
    expect(tx.feeMinor).toBe(5000);
    expect(tx.toAmountMinor).toBe(1000000);
    expect(tx.categoryId).toBeNull();
  });

  it("accountId === toAccountId запрещён", async () => {
    const { accountId } = await setupAccountAndCategory();
    await expect(
      saveTransaction({ type: "transfer", amountMinor: 100, currency: "RUB", accountId, toAccountId: accountId, date: "2026-12-20", description: "" }),
    ).rejects.toThrow(/разными/);
  });

  it("сумма <= 0 запрещена", async () => {
    const { accountId, secondAccountId } = await setupAccountAndCategory();
    await expect(
      saveTransaction({ type: "transfer", amountMinor: 0, currency: "RUB", accountId, toAccountId: secondAccountId, date: "2026-12-20", description: "" }),
    ).rejects.toThrow(/положительным/);
    await expect(
      saveTransaction({ type: "expense", amountMinor: -5, currency: "RUB", accountId, categoryId: "x", date: "2026-12-20", description: "" }),
    ).rejects.toThrow(/положительным/);
  });

  it("отрицательная комиссия запрещена", async () => {
    const { accountId, secondAccountId } = await setupAccountAndCategory();
    await expect(
      saveTransaction({
        type: "transfer", amountMinor: 100, currency: "RUB",
        accountId, toAccountId: secondAccountId, feeMinor: -1, date: "2026-12-20", description: "",
      }),
    ).rejects.toThrow(/Комиссия/);
  });

  it("перевод исключён из доходов/расходов ленты (тип фильтруется)", async () => {
    const { accountId, secondAccountId, categoryId } = await setupAccountAndCategory();
    await saveTransaction({ type: "expense", amountMinor: 5000, currency: "RUB", accountId, categoryId, date: "2026-12-20", description: "Еда" });
    await saveTransaction({ type: "transfer", amountMinor: 900000, currency: "RUB", accountId, toAccountId: secondAccountId, date: "2026-12-20", description: "" });
    const expenses = await listTransactions({ type: "expense" });
    expect(expenses).toHaveLength(1);
    const transfers = await listTransactions({ type: "transfer" });
    expect(transfers).toHaveLength(1);
    expect(transfers[0].feeMinor).toBe(0);
  });
});

describe("T1.6 — Undo и дублирование", () => {
  it("удаление → восстановление (Undo) возвращает запись", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const tx = await saveTransaction({ type: "expense", amountMinor: 75000, currency: "RUB", accountId, categoryId, date: "2026-12-20", description: "Стипуха" });
    await deleteTransaction(tx.id);
    expect(await listTransactions()).toHaveLength(0);
    await restoreTransaction(tx.id);
    const list = await listTransactions();
    expect(list).toHaveLength(1);
    expect(list[0].amountMinor).toBe(75000);
    expect(list[0].deletedAt).toBeNull();
  });

  it("дублирование создаёт копию на сегодня (локальная дата, v1.5.1)", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const tx = await saveTransaction({ type: "expense", amountMinor: 12500, currency: "RUB", accountId, categoryId, date: "2026-12-01", description: "Кофе" });
    const copy = await duplicateTransactionToday(tx.id);
    expect(copy.id).not.toBe(tx.id);
    expect(copy.date).toBe(localTodayIso()); // не UTC: во Владивостоке до 10:00 UTC-день — «вчера»
    expect(copy.amountMinor).toBe(12500);
  });
});

describe("T1.2.4 — теги", () => {
  it("создание, дубликат запрещён, '#' срезается, удаление — tombstone", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const tag = await saveTag({ name: "#Отпуск", color: "#1976D2" });
    expect(tag.name).toBe("Отпуск");
    await expect(saveTag({ name: "отпуск" })).rejects.toThrow(/уже существует/);
    expect(await listTags()).toHaveLength(1);
    await saveTransaction({
      type: "expense", amountMinor: 1000, currency: "RUB",
      accountId, categoryId,
      date: "2026-12-20", description: "С тегом", tagIds: [tag.id],
    });
    // Фильтр ленты по тегу.
    const byTag = await listTransactions({ tagId: tag.id });
    expect(byTag).toHaveLength(1);
    expect(byTag[0].tagNames).toEqual(["Отпуск"]);
    await deleteTag(tag.id);
    expect(await listTags()).toHaveLength(0);
  });
});

describe("T1.2.3 — архивация вместо удаления", () => {
  it("deleteCategory с операциями бросает; архивация сохраняет историю", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    await saveTransaction({ type: "expense", amountMinor: 1000, currency: "RUB", accountId, categoryId, date: "2026-12-20", description: "" });
    await expect(deleteCategory(categoryId)).rejects.toThrow(/архиваци/);
    await archiveCategory(categoryId);
    const all = await listTransactions();
    expect(all).toHaveLength(1); // операции не перепривязаны и не удалены
    const cats = await listCategories({ activeOnly: false });
    expect(cats.find((c) => c.id === categoryId)?.isArchived).toBe(true);
    // Разархивация.
    await archiveCategory(categoryId, false);
    const catsAfter = await listCategories({ activeOnly: true });
    expect(catsAfter.some((c) => c.id === categoryId)).toBe(true);
  });
});

describe("T1.4 — пауза/пропуск/применить сейчас/дедуп", () => {
  it("skipNextRecurring добавляет дату в skippedDates и не создаёт операцию", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 200000, currency: "RUB", accountId, categoryId,
      description: "Аренда", frequency: "monthly", dayOfMonth: 1,
      startDate: "2027-01-01", isPaused: false,
    });
    const skipped = await skipNextRecurring(rule.id, "2026-12-20");
    expect(skipped).toBe("2027-01-01");
    const updated = (await listRecurringRules())[0];
    expect(updated.skippedDates).toContain("2027-01-01");
    // После пропуска ближайшая — февраль.
    const next = await skipNextRecurring(rule.id, "2026-12-20");
    expect(next).toBe("2027-02-01");
  });

  it("applyRecurringNow создаёт операцию ближайшего платежа (детерминированный id)", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 150000, currency: "RUB", accountId, categoryId,
      description: "Подписка", frequency: "monthly", dayOfMonth: 5,
      startDate: "2027-01-05", isPaused: false,
    });
    const tx = await applyRecurringNow(rule.id, "2026-12-20");
    expect(tx?.date).toBe("2027-01-05");
    expect(tx?.id).toBe(`rec:${rule.id}:2027-01-05`);
    // Повторный вызов применяет СЛЕДУЮЩий платёж (новая дата, не дубликат);
    // тот же платёж повторно не создаётся (детерминированный id).
    const again = await applyRecurringNow(rule.id, "2026-12-20");
    expect(again?.date).toBe("2027-02-05");
    expect(again?.id).not.toBe(tx?.id);
    expect(await listTransactions()).toHaveLength(2);
  });

  it("параллельная генерация схлопывается: collectDue → apply ×2 даёт 1 запись", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 90000, currency: "RUB", accountId, categoryId,
      description: "Связь", frequency: "monthly", dayOfMonth: 10,
      startDate: "2026-11-10", isPaused: false,
    });
    const due = await collectDueRecurring("2026-12-20");
    expect(due).toHaveLength(1);
    expect(due[0].dates).toEqual(["2026-11-10", "2026-12-10"]);
    const first = await applyDueRecurring(due);
    expect(first).toBe(2);
    // Второе устройство: те же даты → 0 новых.
    const due2 = await collectDueRecurring("2026-12-20");
    expect(due2).toHaveLength(0);
    const second = await applyDueRecurring(due2);
    expect(second).toBe(0);
    const txs = await listTransactions();
    expect(txs.filter((t) => t.recurringRuleId === rule.id)).toHaveLength(2);
    // tombstone не воскрешает: удалим одну и снова прогоним — запись не пересоздастся содержимо (id существует).
    const one = txs.find((t) => t.date === "2026-11-10")!;
    await deleteTransaction(one.id);
    const due3 = await collectDueRecurring("2026-12-20");
    expect(due3).toHaveLength(0);
    // v1.5.1: прямой вызов applyDueRecurring с tombstone-датой не обходит
    // дедуп детерминированных ID (раньше создавалась запись с новым UUID).
    await applyDueRecurring([{ rule, dates: ["2026-11-10"] }]);
    const raw = await getAll<Transaction>(globalThis.__kaznacheiDb!, STORE.transactions);
    const ruleTxs = raw.filter((t) => t.recurringRuleId === rule.id);
    expect(ruleTxs).toHaveLength(2); // tombstone 11-10 + активная 12-10
    expect(ruleTxs.every((t) => t.id.startsWith("rec:"))).toBe(true);
    expect(ruleTxs.filter((t) => t.date === "2026-11-10" && t.deletedAt)).toHaveLength(1);
  });
});

describe("v2.1.2 (P1-06) — collectDueRecurring пропускает живые автоплатежи", () => {
  it("уже созданная ЖИВАЯ операция не считается накопленной (не только tombstone)", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 90000, currency: "RUB", accountId, categoryId,
      description: "Аренда", frequency: "monthly", dayOfMonth: 10,
      startDate: "2026-11-10", isPaused: false,
    });
    // Живая операция за 2026-11-10 уже существует (детерминированный id
    // rec:<ruleId>:<date>), а lastAppliedDate у правила отстаёт (сбой после
    // записи операций, гонка устройств) — прежний код считал дату
    // «несозданной» и всплывало ложное подтверждение >100 операций.
    await saveTransaction(
      { type: "expense", amountMinor: 90000, currency: "RUB", accountId, categoryId, date: "2026-11-10", description: "Аренда 10 ноября", recurringRuleId: rule.id },
      `rec:${rule.id}:2026-11-10`,
    );
    const due = await collectDueRecurring("2026-12-20");
    const ruleDue = due.find((d) => d.rule.id === rule.id);
    // Живая 2026-11-10 исключена; несозданная 2026-12-10 осталась.
    expect(ruleDue).toBeDefined();
    expect(ruleDue!.dates).toEqual(["2026-12-10"]);
    // applyDueRecurring создаёт только недостающую — дубликатов нет.
    const created = await applyDueRecurring([ruleDue!]);
    expect(created).toBe(1);
    const all = await listTransactions();
    expect(all.filter((t) => t.recurringRuleId === rule.id)).toHaveLength(2);
    expect(all.filter((t) => t.date === "2026-11-10")).toHaveLength(1);
  });
});

describe("v1.5.1 P0-3 — saveRecurringRule сохраняет поля при частичном обновлении", () => {
  it("пауза/возобновление/пропуск не сбрасывают interval и endDate", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 50000, currency: "RUB", accountId, categoryId,
      description: "Кредит", frequency: "monthly", interval: 3, dayOfMonth: 10,
      startDate: "2026-10-10", endDate: "2027-06-10", isPaused: false,
    });
    expect(rule.interval).toBe(3);
    expect(rule.endDate).toBe("2027-06-10");

    // Пауза — частичное обновление (раньше сбрасывала interval → 1, endDate → null).
    await saveRecurringRule({ id: rule.id, isPaused: true });
    let updated = (await listRecurringRules())[0];
    expect(updated.isPaused).toBe(true);
    expect(updated.interval).toBe(3);
    expect(updated.endDate).toBe("2027-06-10");

    // Возобновление.
    await saveRecurringRule({ id: rule.id, isPaused: false });
    updated = (await listRecurringRules())[0];
    expect(updated.interval).toBe(3);
    expect(updated.endDate).toBe("2027-06-10");

    // Пропуск ближайшего платежа — тоже частичное обновление (skippedDates).
    const skipped = await skipNextRecurring(rule.id, "2026-12-20");
    expect(skipped).toBe("2027-01-10");
    updated = (await listRecurringRules())[0];
    expect(updated.interval).toBe(3);
    expect(updated.endDate).toBe("2027-06-10");
    expect(updated.skippedDates).toContain("2027-01-10");
  });

  it("явная передача endDate: null очищает дату, undefined сохраняет", async () => {
    const { accountId, categoryId } = await setupAccountAndCategory();
    const rule = await saveRecurringRule({
      type: "expense", amountMinor: 10000, currency: "RUB", accountId, categoryId,
      description: "Аренда", frequency: "monthly", dayOfMonth: 1,
      startDate: "2026-11-01", endDate: "2027-05-01", isPaused: false,
    });
    // Явный null — очистить дату окончания.
    await saveRecurringRule({ id: rule.id, endDate: null });
    let updated = (await listRecurringRules())[0];
    expect(updated.endDate).toBeNull();
    // Вернуть дату и убедиться, что undefined её сохраняет.
    await saveRecurringRule({ id: rule.id, endDate: "2027-05-01" });
    await saveRecurringRule({ id: rule.id, isPaused: true });
    updated = (await listRecurringRules())[0];
    expect(updated.isPaused).toBe(true);
    expect(updated.endDate).toBe("2027-05-01");
  });
});

describe("v1.5.1 — tombstones вместо жёсткого удаления (подготовка синка Этапа 2)", () => {
  it("deleteCategory без операций — tombstone, из списков категория исчезает", async () => {
    const { categoryId } = await setupAccountAndCategory();
    await deleteCategory(categoryId);
    expect((await listCategories({ activeOnly: false })).find((c) => c.id === categoryId)).toBeUndefined();
    const raw = await getAll<{ id: string; deletedAt: string | null }>(globalThis.__kaznacheiDb!, STORE.categories);
    expect(raw.find((c) => c.id === categoryId)?.deletedAt).not.toBeNull();
  });

  it("upsertBudget с пустым лимитом — tombstone вместо удаления записи", async () => {
    const { categoryId } = await setupAccountAndCategory();
    await upsertBudget(categoryId, "2026-12", 100000);
    expect(await budgetsForMonth("2026-12")).toHaveLength(1);
    await upsertBudget(categoryId, "2026-12", null);
    expect(await budgetsForMonth("2026-12")).toHaveLength(0);
    const raw = await getAll<{ categoryId: string; deletedAt: string | null }>(globalThis.__kaznacheiDb!, STORE.budgets);
    expect(raw.find((b) => b.categoryId === categoryId)?.deletedAt).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// v1.6.1 — saveAccount больше не затирает visibility/ownerMemberId из input
// (баг v1.6.0: personal-счёт из формы молча сохранялся как shared).
// ---------------------------------------------------------------------------
describe("v1.6.1 — personal-счета (T2.4)", () => {
  it("создание счёта с visibility=personal сохраняет visibility и ownerMemberId", async () => {
    const { saveAccount, listAccounts } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Личная карта", type: "debit", currency: "RUB", visibility: "personal" });
    expect(acc.visibility).toBe("personal");
    expect(acc.ownerMemberId).toBe("member-1");
    const fromList = (await listAccounts()).find((a) => a.id === acc.id);
    expect(fromList?.visibility).toBe("personal");
    expect(fromList?.ownerMemberId).toBe("member-1");
  });

  it("явный ownerMemberId из input не затирается", async () => {
    const { saveAccount } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Счёт жены", type: "cash", currency: "RUB", ownerMemberId: "member-2" });
    expect(acc.ownerMemberId).toBe("member-2");
    expect(acc.visibility).toBe("shared"); // дефолт при отсутствии input.visibility
  });

  it("редактирование не сбрасывает personal → shared при частичном обновлении", async () => {
    const { saveAccount } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Личный", type: "debit", currency: "RUB", visibility: "personal" });
    const updated = await saveAccount({ id: acc.id, name: "Личный (переименован)" });
    expect(updated.visibility).toBe("personal");
    expect(updated.ownerMemberId).toBe("member-1");
  });

  it("редактирование может вернуть shared", async () => {
    const { saveAccount } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Был личный", type: "debit", currency: "RUB", visibility: "personal" });
    const updated = await saveAccount({ id: acc.id, visibility: "shared" });
    expect(updated.visibility).toBe("shared");
  });
});

// ---------------------------------------------------------------------------
// v2.1.3 (W-4): тип счёта — миграционный дефолт debit, выбор «Накопления»
// в AccountDialog сохраняется и делает счёт доступным целям (GoalsTab
// фильтрует a.type === "savings").
// ---------------------------------------------------------------------------
describe("v2.1.3 (W-4) — тип счёта: дефолт debit и «Накопления»", () => {
  it("счёт без type (legacy/миграция) получает дефолт debit", async () => {
    const { saveAccount, listAccounts } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Старый счёт", currency: "RUB" });
    expect(acc.type).toBe("debit");
    const list = await listAccounts();
    expect(list.find((a) => a.id === acc.id)?.type).toBe("debit");
  });

  it("тип сохраняется при редактировании и меняется (debit → savings)", async () => {
    const { saveAccount, listAccounts } = await import("@/db/repo");
    const acc = await saveAccount({ name: "Копилка", type: "savings", currency: "RUB" });
    expect(acc.type).toBe("savings");
    // Общий баланс «Обзора» не учитывает savings — счёт существует и виден в списках
    const list = await listAccounts();
    expect(list.find((a) => a.id === acc.id)?.type).toBe("savings");
    // Смена типа в диалоге (редактирование без type в input не затирает существующий)
    const edited = await saveAccount({ id: acc.id, name: "Копилка", isArchived: false });
    expect(edited.type).toBe("savings");
    const changed = await saveAccount({ id: acc.id, name: "Копилка", type: "credit" });
    expect(changed.type).toBe("credit");
  });
});
