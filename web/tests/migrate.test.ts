/** Тесты миграции v1 → v2 (T0.5, DoD: 0.1 + 0.2 → 30 копеек). */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { migrateV1Dump, freshSeed, isoWeekday, type MigrationContext } from "@/db/migrate";
import type { V1Dump } from "@/db/v1";

const fixture: V1Dump = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/v1_dump_sample.json"), "utf-8"),
);

let seq = 0;
const ctx: MigrationContext = {
  deviceId: "device-test-0000-0000-000000000000",
  platform: "web",
  nowUtc: "2026-12-21T00:00:00.000Z",
  today: "2026-12-21",
  uuid: () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
};

describe("money: toMinor (без parseFloat)", () => {
  it("0.1 → 10, 0.2 → 20, сумма = 30 копеек (DoD T0.5)", async () => {
    const { toMinor } = await import("@/domain/money");
    const a = toMinor("0.1");
    const b = toMinor("0.2");
    expect(a).toBe(10);
    expect(b).toBe(20);
    expect(a + b).toBe(30);
  });

  it("19.99 → 1999; запятая и пробелы", async () => {
    const { toMinor } = await import("@/domain/money");
    expect(toMinor("19.99")).toBe(1999);
    expect(toMinor("1 250,50")).toBe(125050);
    expect(toMinor("-12.5")).toBe(-1250);
  });

  it("formatMoney повторяет v1.4.0 (ru-RU + символ)", async () => {
    const { formatMoney } = await import("@/domain/money");
    expect(formatMoney(150500, "RUB")).toBe("1\u00a0505 ₽");
    expect(formatMoney(500, "USD")).toBe("5 $");
    expect(formatMoney(300, "XXX")).toBe("3 XXX");
  });

  it("лишние знаки дробной части округляются, а не обрезаются (round half up)", async () => {
    const { toMinor } = await import("@/domain/money");
    expect(toMinor("100.999")).toBe(10100); // раньше 10099 (обрезка)
    expect(toMinor("0.005")).toBe(1);
    expect(toMinor("1.995")).toBe(200);
    expect(toMinor("-100.999")).toBe(-10100);
    expect(toMinor("2.34")).toBe(234);
  });
});

describe("updates: compareVersions (semver, пререлизы)", () => {
  it("1.10.0 > 1.9.0; v-префикс и равенство", async () => {
    const { compareVersions } = await import("@/domain/updates");
    expect(compareVersions("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareVersions("v1.6.0", "1.5.0")).toBeGreaterThan(0);
    expect(compareVersions("1.5.0", "1.5.0")).toBe(0);
  });

  it("пререлиз младше релиза той же версии: 1.5.0-beta.1 < 1.5.0", async () => {
    const { compareVersions } = await import("@/domain/updates");
    expect(compareVersions("1.5.0-beta.1", "1.5.0")).toBeLessThan(0); // раньше считался «новее»
    expect(compareVersions("1.5.0-beta.1", "1.5.0-beta.2")).toBeLessThan(0);
    expect(compareVersions("1.5.1", "1.5.0-beta.2")).toBeGreaterThan(0);
    expect(compareVersions("2.0.0-rc.1", "1.9.9")).toBeGreaterThan(0);
  });
});

describe("migrateV1Dump (T0.5.3)", () => {
  const out = migrateV1Dump(fixture, ctx);

  it("создаёт дефолтного участника «Я» с валидным UUIDv4", () => {
    expect(out.member.name).toBe("Я");
    expect(out.member.color).toBe("#2E7D32");
    expect(out.member.avatarInitial).toBe("Я");
    expect(out.member.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(out.member.authorId).toBe(out.member.id); // никакой магии «primary»
  });

  it("создаёт Device и FamilySettings (singleton)", () => {
    expect(out.device.id).toBe(ctx.deviceId);
    expect(out.device.memberId).toBe(out.member.id);
    expect(out.device.platform).toBe("web");
    expect(out.familySettings.id).toBe("family_settings");
    expect(out.familySettings.baseCurrency).toBe("RUB");
    expect(out.familySettings.budgetPeriodStartDay).toBe(1);
    expect(out.familySettings.defaultScopeFilter).toBe("shared_and_mine");
  });

  it("переносит base_currency и theme из настроек v1", () => {
    expect(out.localSettings.theme).toBe("dark");
    expect(out.localSettings.currentMemberId).toBe(out.member.id);
    expect(out.localSettings.migratedV1).toBe(true);
  });

  it("счета: UUID вместо числовых id, ownerMemberId, visibility shared", () => {
    expect(out.accounts).toHaveLength(3);
    for (const a of out.accounts) {
      expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(a.ownerMemberId).toBe(out.member.id);
      expect(a.visibility).toBe("shared");
      expect(a.authorId).toBe(out.member.id);
      expect(a.deviceId).toBe(ctx.deviceId);
    }
    const acc2 = out.accounts.find((a) => a.name === "Наличные")!;
    expect(acc2.initialBalanceMinor).toBe(320025);
    const acc3 = out.accounts.find((a) => a.name === "Копилка на отпуск")!;
    expect(acc3.isArchived).toBe(true);
    expect(acc3.type).toBe("savings");
  });

  it("транзакции: amountMinor = Math.round(amount*100), 0.1→10, 19.99→1999", () => {
    expect(out.transactions).toHaveLength(7); // 9 − 2 шаблона
    const bread = out.transactions.find((t) => t.description?.includes("Хлеб"))!;
    const matches = out.transactions.find((t) => t.description?.includes("Спички"))!;
    expect(bread.amountMinor).toBe(10);
    expect(matches.amountMinor).toBe(20);
    expect(bread.amountMinor + matches.amountMinor).toBe(30); // DoD: 0,30 ₽
    const fare = out.transactions.find((t) => t.description?.includes("Проезд"))!;
    expect(fare.amountMinor).toBe(1999);
    expect(fare.updatedAt).toBe("2026-12-07T12:10:00.000Z");
    const usd = out.transactions.find((t) => t.currency === "USD")!;
    expect(usd.baseCurrencyCode).toBe("RUB");
    expect(usd.exchangeRateToBase).toBe(1.0);
  });

  it("все authorId — валидный Member.id, accountId — строка (обязателен)", () => {
    for (const t of out.transactions) {
      expect(t.authorId).toBe(out.member.id);
      expect(typeof t.accountId).toBe("string");
      expect(t.accountId.length).toBeGreaterThan(0);
      expect(t.deletedAt).toBeNull();
    }
  });

  it("операция без счёта получает fallback-счёт (v2: accountId обязателен)", () => {
    const orphan = out.transactions.find((t) => t.description?.includes("неактивной категории"))!;
    expect(orphan.accountId).toBe(out.accounts[0].id);
  });

  it("операции есть, счетов нет → восстановительный счёт (fallback ≠ пустая строка)", () => {
    const noAcc: V1Dump = { ...fixture, accounts: [], categories: [], recurring: [] };
    const out2 = migrateV1Dump(noAcc, ctx);
    expect(out2.accounts).toHaveLength(1);
    expect(out2.accounts[0].name).toBe("Восстановленный счёт");
    expect(out2.accounts[0].includeInTotal).toBe(true);
    expect(out2.transactions.length).toBeGreaterThan(0);
    for (const t of out2.transactions) {
      expect(t.accountId).toBe(out2.accounts[0].id);
      expect(t.accountId.length).toBeGreaterThan(0);
    }
    for (const r of out2.recurringRules) {
      expect(r.accountId).toBe(out2.accounts[0].id);
    }
  });

  it("перевод: toAccountId проставлен, categoryId = null", () => {
    const transfer = out.transactions.find((t) => t.type === "transfer")!;
    const from = out.mapping.accounts.get(1)!;
    const to = out.mapping.accounts.get(2)!;
    expect(transfer.accountId).toBe(from);
    expect(transfer.toAccountId).toBe(to);
    expect(transfer.categoryId).toBeNull();
    expect(transfer.feeMinor).toBe(0);
  });

  it("шаблоны (is_template) уходят в отдельный локальный store", () => {
    expect(out.templates).toHaveLength(2);
    const coffee = out.templates.find((t) => t.description === "Кофе 250")!;
    expect(coffee.amountMinor).toBe(25000);
  });

  it("категории: маппинг id, кириллица сохраняется, архив помечен", () => {
    const products = out.categories.find((c) => c.name === "Продукты")!;
    expect(products.id).toBe(out.mapping.categories.get(2));
    const fun = out.categories.find((c) => c.name === "Развлечения")!;
    expect(fun.isArchived).toBe(true);
  });

  it("месячные лимиты категорий → Budget v2 на текущий месяц", () => {
    expect(out.budgets).toHaveLength(2);
    const productsBudget = out.budgets.find(
      (b) => b.categoryId === out.mapping.categories.get(2),
    )!;
    expect(productsBudget.amountMinor).toBe(2500000);
    expect(productsBudget.currency).toBe("RUB");
    expect(productsBudget.monthKey).toBe("2026-12");
    expect(productsBudget.periodStartDay).toBe(1);
    const transportBudget = out.budgets.find(
      (b) => b.categoryId === out.mapping.categories.get(3),
    )!;
    expect(transportBudget.amountMinor).toBe(500050);
  });

  it("регулярные платежи → RecurringRule v2 (weekly → daysOfWeek)", () => {
    expect(out.recurringRules).toHaveLength(3);
    const weekly = out.recurringRules.find((r) => r.frequency === "weekly")!;
    expect(weekly.amountMinor).toBe(3200000);
    expect(weekly.daysOfWeek).toEqual([isoWeekday("2026-12-25")]);
    expect(weekly.startDate).toBe("2026-12-25");
    expect(weekly.lastAppliedDate).toBeNull();
    const paused = out.recurringRules.find((r) => r.amountMinor === 650040)!;
    expect(paused.isPaused).toBe(true);
    expect(paused.dayOfMonth).toBe(31);
  });
});

describe("freshSeed (чистая установка)", () => {
  it("создаёт 15 дефолтных категорий v1.4.0 и счёт «Основной счёт»", () => {
    const out = freshSeed(ctx);
    expect(out.categories).toHaveLength(15);
    expect(out.categories.map((c) => c.name)).toContain("Прочие доходы");
    expect(out.accounts).toHaveLength(1);
    expect(out.accounts[0].name).toBe("Основной счёт");
    expect(out.accounts[0].initialBalanceMinor).toBe(0);
    expect(out.accounts[0].currency).toBe("RUB");
    expect(out.localSettings.migrationSnapshotAt).toBeNull();
  });
});
