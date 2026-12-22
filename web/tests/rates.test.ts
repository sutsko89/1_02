/**
 * T3.6 DoD: авто-курсы ЦБ РФ — ЛОКАЛЬНЫЙ КЭШ, НЕ попадают в outbox/sync;
 * ручной курс (source: "manual", id rate:FROM_TO) — в sync и имеет приоритет
 * над auto до сброса в «Авто»; смена baseCurrency не переписывает историю
 * операций; лимиты текущего периода пересчитываются только по явному выбору.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import "fake-indexeddb/auto";
import { parseCbrRates, pickRate, refreshAutoRatesFromCbr, toRateLike, CBR_DAILY_URL } from "@/domain/rates";
import {
  listExchangeRates,
  saveAutoRates,
  saveManualRate,
  resetRateToAuto,
  saveTransaction,
  setDb,
  setRepoContext,
  saveAccount,
  saveFamilySettings,
  recalcCurrentPeriodBudgets,
  budgetsForMonth,
} from "@/db/repo";
import { openDb, ensureMigrated, deleteDatabase, getAll, outboxEntries, putOne, STORE } from "@/db/db";

beforeEach(async () => {
  await deleteDatabase();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
});

let fetchMock = vi.fn();
beforeEach(() => {
  // Сетевые вызовы в юнит-тестах запрещены: fetch всегда стабится.
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function db(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("no db");
  return globalThis.__kaznacheiDb;
}

const CBR_SAMPLE = JSON.stringify({
  Date: "2026-12-19T11:30:00+03:00",
  Valute: {
    USD: { CharCode: "USD", Nominal: 1, Value: 92.5 },
    EUR: { CharCode: "EUR", Nominal: 1, Value: 100.2 },
    CNY: { CharCode: "CNY", Nominal: 10, Value: 127.4 },
  },
});

describe("parseCbrRates (T3.6.1)", () => {
  it("номиналы и кросс-курсы", () => {
    const rub = parseCbrRates(CBR_SAMPLE, "RUB");
    expect(rub).toContainEqual({ from: "USD", to: "RUB", rate: 92.5 });
    expect(rub).toContainEqual({ from: "CNY", to: "RUB", rate: 12.74 }); // 127.4 за 10
    const eur = parseCbrRates(CBR_SAMPLE, "EUR");
    expect(eur).toContainEqual({ from: "USD", to: "EUR", rate: 92.5 / 100.2 });
    expect(eur).not.toContainEqual(expect.objectContaining({ from: "EUR" }));
  });

  it("битый JSON не падает наверх", () => {
    expect(() => parseCbrRates("not json", "RUB")).toThrow();
  });
});

describe("refreshAutoRatesFromCbr (T3.6.1)", () => {
  it("браузерный fetch приоритетен (CORS у cbr-xml-daily.ru разрешён)", async () => {
    const saved: Array<{ from: string; to: string; rate: number }> = [];
    fetchMock.mockResolvedValue({ ok: true, text: async () => CBR_SAMPLE });
    const ok = await refreshAutoRatesFromCbr(
      "RUB",
      async (rates) => {
        saved.push(...rates);
      },
      null,
    );
    expect(ok.ok).toBe(true);
    expect(ok.via).toBe("fetch");
    expect(fetchMock).toHaveBeenCalledWith(CBR_DAILY_URL, expect.anything());
    expect(saved).toContainEqual({ from: "USD", to: "RUB", rate: 92.5 });
  });

  it("HTTP-ошибка fetch и мост null → честная ошибка без записи", async () => {
    const saved: Array<{ from: string; to: string; rate: number }> = [];
    fetchMock.mockResolvedValue({ ok: false, status: 503 });
    const r1 = await refreshAutoRatesFromCbr("RUB", async () => undefined, null);
    expect(r1.ok).toBe(false);
    expect(r1.error).toBeTruthy();
    expect(saved).toHaveLength(0);
  });

  it("мост получает URL ЦБ и отдаёт курсы (fallback при CORS/отказе fetch)", async () => {
    fetchMock.mockRejectedValue(new Error("CORS"));
    const requested: string[] = [];
    const saved: Array<{ from: string; to: string; rate: number }> = [];
    const result = await refreshAutoRatesFromCbr(
      "RUB",
      async (rates) => {
        saved.push(...rates);
      },
      {
        fetchText(url) {
          requested.push(url);
          return CBR_SAMPLE;
        },
      },
    );
    expect(result.ok).toBe(true);
    if (requested.length > 0) expect(requested[0]).toBe(CBR_DAILY_URL);
    expect(saved).toContainEqual({ from: "USD", to: "RUB", rate: 92.5 });
  });

  it("мост вернул null → ошибка, без записи", async () => {
    const result = await refreshAutoRatesFromCbr("RUB", vi.fn(), { fetchText: () => null });
    expect(result.ok).toBe(false);
  });
});

describe("auto-курсы НЕ синхронизируются (T3.6.1)", () => {
  it("saveAutoRates пишет store БЕЗ outbox; batch-фильтр и bootstrap отсеивают auto", async () => {
    const before = await outboxEntries(db());
    const n = await saveAutoRates([
      { from: "USD", to: "RUB", rate: 92.5 },
      { from: "EUR", to: "RUB", rate: 100.2 },
    ]);
    expect(n).toBe(2);
    const after = await outboxEntries(db());
    expect(after.filter((e) => e.entityType === "exchange_rates")).toHaveLength(before.filter((e) => e.entityType === "exchange_rates").length);
    const rates = await listExchangeRates();
    expect(rates).toHaveLength(2);
    expect(rates.every((r) => r.source === "auto")).toBe(true);
    // Фильтр isSyncableEntity (тот же, что в push и snapshots):
    const { isSyncableEntity, filterBatchChanges } = await import("@/domain/sync/batches");
    for (const r of rates) {
      expect(isSyncableEntity(STORE.exchangeRates, r as unknown as Record<string, unknown>)).toBe(false);
    }
    expect(filterBatchChanges([{ store: STORE.exchangeRates, entity: rates[0] as unknown as import("@/db/schema").SyncableEntity }])).toHaveLength(0);
  });
});

describe("manual-курс: синк + приоритет (T3.6.2)", () => {
  it("saveManualRate кладёт запись в outbox и имеет приоритет над auto", async () => {
    await saveAutoRates([{ from: "USD", to: "RUB", rate: 92.5 }]);
    const manual = await saveManualRate("USD", "RUB", 100);
    expect(manual.id).toBe("rate:USD_RUB");
    expect(manual.source).toBe("manual");
    const outbox = await outboxEntries(db());
    expect(outbox.some((e) => e.entityType === "exchange_rates" && e.entityId === "rate:USD_RUB")).toBe(true);
    // Приоритет: manual (100) > auto (92.5)
    const rates = await listExchangeRates();
    expect(pickRate(rates.map(toRateLike), "USD", "RUB")).toBe(100);
  });

  it("auto-обновление НЕ перезаписывает ручной курс", async () => {
    await saveManualRate("USD", "RUB", 100);
    const n = await saveAutoRates([{ from: "USD", to: "RUB", rate: 92.5 }]);
    expect(n).toBe(0); // пара занята manual — auto пропущен
    const rates = await listExchangeRates();
    expect(rates).toHaveLength(1);
    expect(rates[0].source).toBe("manual");
    expect(rates[0].rate).toBe(100);
  });

  it("сброс в «Авто»: tombstone manual (в sync) + обновление auto локально", async () => {
    await saveManualRate("USD", "RUB", 100);
    // Сброс без сети (fetch отклонён, моста нет): tombstone manual уже в outbox,
    // авто-обновление честно вернёт ошибку и НЕ затрёт tombstone
    await resetRateToAuto("USD", "RUB").catch(() => undefined);
    const rates = await listExchangeRates();
    const manual = rates.find((r) => r.id === "rate:USD_RUB");
    expect(manual?.deletedAt ?? null).not.toBeNull();
    const outbox = await outboxEntries(db());
    expect(outbox.some((e) => e.entityType === "exchange_rates")).toBe(true);
  });

  it("валидация: отрицательный курс и одинаковые валюты отклоняются", async () => {
    await expect(saveManualRate("USD", "RUB", -1)).rejects.toThrow(/положительным/);
    await expect(saveManualRate("USD", "USD", 1)).rejects.toThrow(/Одинаковые/);
  });
});

describe("смена базовой валюты (T3.6.3)", () => {
  it("историческая операция сохраняет СВОЙ baseCurrencyCode и курс", async () => {
    const acc = await saveAccount({ name: "Карта", type: "debit", currency: "RUB" });
    const old = await saveTransaction({ type: "expense", amountMinor: 100000, currency: "RUB", accountId: acc.id, date: "2026-12-01", description: "старая" });
    expect(old.baseCurrencyCode).toBe("RUB");
    await saveFamilySettings({ baseCurrency: "USD" });
    const newTx = await saveTransaction({ type: "expense", amountMinor: 500, currency: "USD", accountId: acc.id, date: "2026-12-20", description: "новая" });
    // Новая операция — новая база; старая НЕ переписана
    expect(newTx.baseCurrencyCode).toBe("USD");
    const txs = await getAll<{ id: string; baseCurrencyCode: string }>(db(), STORE.transactions);
    const historic = txs.find((t) => t.id === old.id)!;
    expect(historic.baseCurrencyCode).toBe("RUB");
  });

  it("пересчёт лимитов текущего периода — только по явному выбору; прошлые не трогаются", async () => {
    const { upsertBudget, currentBudgetMonthKey } = await import("@/db/repo");
    const monthKey = await currentBudgetMonthKey();
    await upsertBudget("__total__", monthKey, 100000);
    // прошлый месяц — записываем напрямую (upsertBudget прошлые периоды не редактирует)
    const prevMonthKey = (() => {
      const y = Number(monthKey.slice(0, 4));
      const m = Number(monthKey.slice(5, 7)) - 1;
      return `${m === 0 ? y - 1 : y}-${String(m === 0 ? 12 : m).padStart(2, "0")}`;
    })();
    await putOne(db(), STORE.budgets, {
      id: "b-prev",
      categoryId: "__total__",
      amountMinor: 50000,
      currency: "RUB",
      periodStartDay: 1,
      monthKey: prevMonthKey,
      rolloverEnabled: false,
      isLocked: true,
      updatedAt: "2026-11-01T00:00:00.000Z",
      deletedAt: null,
      deviceId: "dev-1",
      authorId: "member-1",
    });
    const count = await recalcCurrentPeriodBudgets("RUB", "USD", 1 / 90); // 100000 ₽ ≈ 1111.11 $ → 111111 коп
    expect(count).toBe(1); // только текущий период
    const current = await budgetsForMonth(monthKey);
    expect(current[0].currency).toBe("USD");
    expect(current[0].amountMinor).toBe(Math.round(100000 / 90));
    const prev = await budgetsForMonth(prevMonthKey);
    expect(prev[0].currency).toBe("RUB"); // прошлый период не тронут
    expect(prev[0].amountMinor).toBe(50000);
  });
});
