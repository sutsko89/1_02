/** T2.1 DoD: формат файлов (батчи/указатели/снапшоты), фильтр manual-курсов, scope (T2.4). */
import { describe, expect, it } from "vitest";
import {
  batchPath,
  filterBatchChanges,
  parseBatchFile,
  parseBatchName,
  parsePointerFile,
  parseSnapshotName,
  padSeq,
  pointerPath,
  snapshotPath,
  sortBatchPaths,
} from "@/domain/sync/batches";
import { isAccountVisible, filterTxByScope, visibleAccounts } from "@/domain/sync/scope";
import { Account, ScopeFilter, Transaction } from "@/db/schema";

describe("sync/batches: имена файлов", () => {
  it("padSeq: 12 цифр, лексикография = порядок", () => {
    expect(padSeq(1)).toBe("000000000001");
    expect(padSeq(123456789)).toBe("000000123456789".slice(-12));
    expect(padSeq(2) > padSeq(1)).toBe(true);
    expect(padSeq(999) > padSeq(1000)).toBe(false);
  });

  it("roundtrip имени батча", () => {
    const p = batchPath("dev-1", 42);
    expect(p).toBe("batches/dev-1/000000000042.json");
    expect(parseBatchName(p)).toEqual({ deviceId: "dev-1", seq: 42 });
    expect(parseBatchName("batches/dev-1/42.json")).toBeNull();
    expect(parseBatchName("pointers/dev-1.json")).toBeNull();
    expect(parseSnapshotName(snapshotPath(7))).toBe(7);
    expect(parseSnapshotName("snapshot-0.json")).toBeNull();
  });

  it("sortBatchPaths: по устройству, затем по seq", () => {
    const sorted = sortBatchPaths([
      batchPath("dev-b", 2),
      batchPath("dev-a", 10),
      batchPath("dev-a", 2),
      pointerPath("dev-a"),
    ]);
    expect(sorted).toEqual([
      batchPath("dev-a", 2),
      batchPath("dev-a", 10),
      batchPath("dev-b", 2),
      pointerPath("dev-a"),
    ]);
  });
});

describe("sync/batches: парсинг и защита", () => {
  const batchJson = {
    v: 1,
    kind: "batch",
    batchId: "5",
    deviceId: "dev-1",
    createdAt: "2026-01-01T00:00:00Z",
    changes: [
      {
        store: "accounts",
        entity: { id: "a1", updatedAt: "2026-01-01T00:00:00Z", deletedAt: null, deviceId: "dev-1", authorId: "m1", name: "Основной" },
      },
    ],
  };

  it("валидный батч парсится; имя обязано совпадать с содержимым", () => {
    const text = JSON.stringify(batchJson);
    const name = batchPath("dev-1", 5);
    expect(parseBatchFile(name, text).changes).toHaveLength(1);
    expect(() => parseBatchFile(batchPath("dev-2", 5), text)).toThrow("не совпадает");
    expect(() => parseBatchFile(name, "{\"v\":1}")).toThrow();
    expect(() => parseBatchFile(name, "не json")).toThrow();
  });

  it("битый указатель отклоняется; валидный парсится", () => {
    const pointer = { v: 1, kind: "pointer", deviceId: "dev-1", lastSeenAt: "2026-01-01T00:00:00Z", acked: { "dev-2": 10 }, snapshotN: 2 };
    const name = pointerPath("dev-1");
    expect(parsePointerFile(name, JSON.stringify(pointer)).acked["dev-2"]).toBe(10);
    expect(() => parsePointerFile(pointerPath("dev-9"), JSON.stringify(pointer))).toThrow();
    expect(() => parsePointerFile(name, JSON.stringify({ ...pointer, acked: "не объект" }))).toThrow();
  });

  it("filterBatchChanges: только синхронизируемые store и ТОЛЬКО manual-курсы", () => {
    const out = filterBatchChanges([
      { store: "exchange_rates", entity: { id: "r1", source: "auto" } as never },
      { store: "exchange_rates", entity: { id: "r2", source: "manual" } as never },
      { store: "templates", entity: { id: "t1" } as never },
      { store: "accounts", entity: { id: "a1" } as never },
    ]);
    expect(out.map((c) => `${c.store}:${(c.entity as { id: string }).id}`)).toEqual(["exchange_rates:r2", "accounts:a1"]);
  });
});

// ---------------------------------------------------------------------------
// T2.4: видимость личных счетов (ScopeFilter)
// ---------------------------------------------------------------------------

function acc(id: string, visibility: "shared" | "personal", owner: string): Account {
  return {
    id,
    name: id,
    type: "debit",
    currency: "RUB",
    initialBalanceMinor: 0,
    ownerMemberId: owner,
    visibility,
    icon: "💳",
    color: "#000",
    sortOrder: 0,
    isArchived: false,
    includeInTotal: true,
    updatedAt: "",
    deletedAt: null,
    deviceId: "d",
    authorId: owner,
  };
}

const ME = "me";
const SPOUSE = "spouse";

describe("sync/scope: isAccountVisible (T2.4)", () => {
  const accounts = [acc("shared-1", "shared", ME), acc("my-personal", "personal", ME), acc("spouse-personal", "personal", SPOUSE)];

  it("shared_and_mine (дефолт): общие + свои; чужие личные скрыты", () => {
    expect(visibleAccounts(accounts, ME, "shared_and_mine").map((a) => a.id)).toEqual(["shared-1", "my-personal"]);
    expect(visibleAccounts(accounts, SPOUSE, "shared_and_mine").map((a) => a.id)).toEqual(["shared-1", "spouse-personal"]);
  });

  it("shared_only / mine_only / all_family", () => {
    expect(visibleAccounts(accounts, ME, "shared_only").map((a) => a.id)).toEqual(["shared-1"]);
    expect(visibleAccounts(accounts, ME, "mine_only").map((a) => a.id)).toEqual(["shared-1", "my-personal"]);
    expect(visibleAccounts(accounts, ME, "all_family").map((a) => a.id)).toEqual(["shared-1", "my-personal", "spouse-personal"]);
  });

  it("isAccountVisible: точечно", () => {
    expect(isAccountVisible(accounts[2], ME, "shared_and_mine")).toBe(false);
    expect(isAccountVisible(accounts[2], ME, "all_family")).toBe(true);
  });
});

function tx(id: string, accountId: string, toAccountId: string | null = null): Transaction {
  return {
    id,
    type: toAccountId ? "transfer" : "expense",
    amountMinor: 10000,
    currency: "RUB",
    baseCurrencyCode: "RUB",
    exchangeRateToBase: 1,
    accountId,
    toAccountId,
    toAmountMinor: null,
    feeMinor: 0,
    categoryId: null,
    date: "2026-01-01",
    description: "",
    tagIds: [],
    recurringRuleId: null,
    debtId: null,
    debtAction: null,
    importBatchId: null,
    createdAt: "",
    receiptId: null,
    updatedAt: "",
    deletedAt: null,
    deviceId: "d",
    authorId: ME,
  };
}

describe("sync/scope: фильтр ленты по счетам (T2.4)", () => {
  const accounts = [acc("shared-1", "shared", ME), acc("my-personal", "personal", ME), acc("spouse-personal", "personal", SPOUSE)];

  it("чужие личные счета скрыты из ленты при дефолтном фильтре", () => {
    const txs = [tx("t1", "shared-1"), tx("t2", "my-personal"), tx("t3", "spouse-personal")];
    expect(filterTxByScope(txs, accounts, ME, "shared_and_mine").map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("перевод виден, если виден хотя бы один из двух счетов", () => {
    const txs = [tx("tr1", "shared-1", "spouse-personal"), tx("tr2", "spouse-personal", "shared-1"), tx("tr3", "spouse-personal", "spouse-personal2")];
    const visible = filterTxByScope(txs, accounts, ME, "shared_and_mine");
    expect(visible.map((t) => t.id)).toEqual(["tr1", "tr2"]);
  });

  it("tombstones удаляются фильтром", () => {
    const t = tx("t9", "shared-1");
    t.deletedAt = "2026-01-02T00:00:00Z";
    expect(filterTxByScope([t], accounts, ME, "shared_and_mine")).toHaveLength(0);
  });
});
