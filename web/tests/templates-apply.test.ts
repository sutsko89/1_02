/**
 * v2.1.2 (P1-08): применение шаблона перевода (applyTemplate).
 *  - валюта перевода = валюта счёта списания (а не валюта шаблона);
 *  - кросс-валютный перевод: toAmountMinor строго по курсу;
 *  - курса нет — ЯВНАЯ ошибка вместо молчаливой конвертации 1:1;
 *  - шаблон без счёта зачисления — явная ошибка.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { applyTemplate } from "@/components/dialogs";
import { saveAccount, saveManualRate, setDb, setRepoContext } from "@/db/repo";
import { deleteDatabase, ensureMigrated, getAll, openDb, STORE } from "@/db/db";
import { Template, Transaction } from "@/db/schema";

beforeEach(async () => {
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

const tpl = (p: Partial<Template>): Template => ({
  id: "tpl-1",
  type: "transfer",
  amountMinor: 10000, // $100.00
  currency: "USD",
  accountId: "",
  toAccountId: null,
  categoryId: null,
  description: "перевод по шаблону",
  createdAt: "2026-06-01T00:00:00.000Z",
  updatedAt: "2026-06-01T00:00:00.000Z",
  ...p,
});

async function savedTxs(): Promise<Transaction[]> {
  return getAll<Transaction>(globalThis.__kaznacheiDb!, STORE.transactions);
}

describe("v2.1.2 (P1-08) — applyTemplate: переводы", () => {
  it("кросс-валютный перевод: toAmountMinor по курсу, валюта = валюта счёта списания", async () => {
    const usd = await saveAccount({ name: "Доллары", type: "cash", currency: "USD" });
    const rub = await saveAccount({ name: "Рубли", type: "debit", currency: "RUB" });
    await saveManualRate("USD", "RUB", 90);
    await applyTemplate(tpl({ accountId: usd.id, toAccountId: rub.id }), null);
    const txs = await savedTxs();
    expect(txs).toHaveLength(1);
    expect(txs[0].currency).toBe("USD"); // валюта счёта списания, а не «шаблонная»
    expect(txs[0].toAmountMinor).toBe(900000); // 100 USD × 90 = 9000 RUB
    expect(txs[0].accountId).toBe(usd.id);
    expect(txs[0].toAccountId).toBe(rub.id);
  });

  it("нет курса — явная ошибка вместо молчаливой 1:1", async () => {
    const usd = await saveAccount({ name: "Доллары", type: "cash", currency: "USD" });
    const rub = await saveAccount({ name: "Рубли", type: "debit", currency: "RUB" });
    await expect(applyTemplate(tpl({ accountId: usd.id, toAccountId: rub.id }), null)).rejects.toThrow(
      /Курса USD → RUB нет/,
    );
    expect(await savedTxs()).toHaveLength(0);
  });

  it("удалённый ручной курс (tombstone) не конвертирует — тоже явная ошибка", async () => {
    // resetRateToAuto обновляет авто-курсы ЦБ по сети — в тестах сеть запрещена:
    // стабим fetch (offline), чтобы tombstone был единственным «рукой» в store.
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("offline");
    }));
    try {
      const usd = await saveAccount({ name: "Доллары", type: "cash", currency: "USD" });
      const rub = await saveAccount({ name: "Рубли", type: "debit", currency: "RUB" });
      await saveManualRate("USD", "RUB", 90);
      const { resetRateToAuto } = await import("@/db/repo");
      await resetRateToAuto("USD", "RUB"); // tombstone вместо живого manual
      await expect(applyTemplate(tpl({ accountId: usd.id, toAccountId: rub.id }), null)).rejects.toThrow(
        /Курса USD → RUB нет/,
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("шаблон перевода без счёта зачисления — явная ошибка", async () => {
    const usd = await saveAccount({ name: "Доллары", type: "cash", currency: "USD" });
    await expect(applyTemplate(tpl({ accountId: usd.id, toAccountId: null }), null)).rejects.toThrow(
      /нет счёта зачисления/,
    );
    expect(await savedTxs()).toHaveLength(0);
  });

  it("одно-валютный перевод: валюта счёта списания, toAmountMinor не пишется", async () => {
    const r1 = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const r2 = await saveAccount({ name: "Наличные", type: "cash", currency: "RUB" });
    await applyTemplate(tpl({ currency: "RUB", amountMinor: 50000, accountId: r1.id, toAccountId: r2.id }), null);
    const txs = await savedTxs();
    expect(txs).toHaveLength(1);
    expect(txs[0].currency).toBe("RUB");
    expect(txs[0].toAmountMinor).toBeNull();
    expect(txs[0].toAccountId).toBe(r2.id);
  });
});

// ---------------------------------------------------------------------------
// v2.1.3 (W-1): шторка «По шаблону» в «Операциях» применяет шаблоны строго
// через applyTemplate. Контракты: шаблон расхода/дохода без счёта (и без
// фолбэка из фильтра) — ЯВНАЯ ошибка вместо молчаливой битой записи с
// пустым accountId (saveTransaction пустой accountId не валидирует);
// фолбэк-счёт из фильтра используется, если у шаблона счёта нет.
// ---------------------------------------------------------------------------
describe("v2.1.3 (W-1) — applyTemplate: счёт обязателен, фолбэк фильтра", () => {
  it("расход без счёта (fallback null) — ЯВНАЯ ошибка, записи не создаёт", async () => {
    await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    await expect(
      applyTemplate(tpl({ type: "expense", currency: "RUB", amountMinor: 25000, accountId: "" }), null),
    ).rejects.toThrow(/У шаблона не указан счёт/);
    expect(await savedTxs()).toHaveLength(0);
  });

  it("расход без счёта в шаблоне — берётся фолбэк-счёт из фильтра", async () => {
    const card = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    await applyTemplate(tpl({ type: "expense", currency: "RUB", amountMinor: 25000, accountId: "" }), card.id);
    const txs = await savedTxs();
    expect(txs).toHaveLength(1);
    expect(txs[0].accountId).toBe(card.id);
    expect(txs[0].type).toBe("expense");
  });

  it("счёт шаблона приоритетнее фолбэка фильтра", async () => {
    const tplAcc = await saveAccount({ name: "Счёт шаблона", type: "cash", currency: "RUB" });
    const filterAcc = await saveAccount({ name: "Счёт фильтра", type: "debit", currency: "RUB" });
    await applyTemplate(tpl({ type: "expense", currency: "RUB", amountMinor: 25000, accountId: tplAcc.id }), filterAcc.id);
    const txs = await savedTxs();
    expect(txs).toHaveLength(1);
    expect(txs[0].accountId).toBe(tplAcc.id);
  });
});
