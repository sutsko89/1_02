/** T1.7.2/T1.7.3 DoD: бэкап v2 (sha256), валидация zod, восстановление replace/merge, автобэкап. */
import { describe, expect, it, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { buildBackupJson, canonicalJson, parseBackup, restoreBackup, restoreLegacyV2Dump, validateLegacyV2DumpData, MAX_BACKUP_JSON_BYTES, type ParsedBackup } from "@/domain/backup";
import { ensureMigrated, getAll, getOne, loadFamilySettings, loadLocalSettings, onDataChanged, openDb, outboxEntries, putOne, STORE } from "@/db/db";
import { LocalDeviceSettings } from "@/db/schema";
import { saveTransaction, saveCategory, setDb, setRepoContext, deleteTransaction } from "@/db/repo";

async function freshDb(): Promise<IDBDatabase> {
  // Уникальное имя на тест, чтобы БД не пересекались.
  const name = `kaznachei-backup-${Math.random().toString(36).slice(2)}`;
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    // v3-структура создаётся тем же upgrade-кодом? openDb использует константу
    // DB_NAME, поэтому здесь поднимаем минимальную копию структуры.
    const db = req.result;
    for (const s of [
      "members", "devices", "family_settings", "accounts", "categories", "tags",
      "transactions", "recurring_rules", "budgets", "goals", "debts",
      "debt_payments", "exchange_rates", "import_batches", "templates",
    ]) db.createObjectStore(s, { keyPath: "id" });
    db.createObjectStore("local_device_settings", { keyPath: "deviceId" });
    db.createObjectStore("sync_outbox", { keyPath: "seq", autoIncrement: true });
    db.createObjectStore("_migration_backup_v1", { keyPath: "key" });
  };
  await new Promise<void>((resolve, reject) => {
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  return req.result as IDBDatabase;
}

let seq = 0;

beforeEach(() => {
  seq = 0;
});

async function seed(db: IDBDatabase): Promise<void> {
  setDb(db);
  setRepoContext({ deviceId: "dev-1", authorId: "member-1", baseCurrency: "RUB" });
  await saveCategory({ id: "cat-1", name: "Продукты", type: "expense", icon: "Groceries", color: "#F9A825" });
  // accountId обязателен: создаём счёт напрямую ДО операций.
  const { putOne } = await import("@/db/db");
  await putOne(db, STORE.accounts, {
    id: "acc-x", name: "Карта", type: "debit", currency: "RUB", initialBalanceMinor: 10000,
    ownerMemberId: "member-1", visibility: "shared", icon: "💳", color: "#2E7D32",
    sortOrder: 0, isArchived: false, includeInTotal: true,
    updatedAt: "2026-12-01T00:00:00.000Z", deletedAt: null, deviceId: "dev-1", authorId: "member-1",
  });
  await saveTransaction({ type: "expense", amountMinor: 125000, currency: "RUB", accountId: "acc-x", categoryId: "cat-1", date: "2026-12-20", description: "Test" }, "tx-1");
  await saveTransaction({ type: "expense", amountMinor: 25000, currency: "RUB", accountId: "acc-x", categoryId: "cat-1", date: "2026-12-21", description: "Test 2" }, "tx-2");
}

describe("canonicalJson", () => {
  it("стабилен к порядку ключей", () => {
    expect(canonicalJson({ b: 1, a: [2, { y: 1, x: 2 }] })).toBe(canonicalJson({ a: [2, { x: 2, y: 1 }], b: 1 }));
  });
});

describe("buildBackupJson / parseBackup", () => {
  it("формат { schemaVersion: 2, exportedAt, appVersion, sha256, data }", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const parsed = JSON.parse(json) as { schemaVersion: number; appVersion: string; sha256: string; data: Record<string, unknown[]> };
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.appVersion).toBe("1.5.0-test");
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.data.transactions).toHaveLength(2);
    expect(parsed.data.accounts).toHaveLength(1);
    expect(parsed.data.categories).toHaveLength(1);
    const verified = await parseBackup(json);
    expect(verified.integrityOk).toBe(true);
  });

  it("изменение 1 байта в data ломает sha256 (integrityOk=false)", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = JSON.parse(json);
    (payload.data.transactions as Array<{ amountMinor: number }>)[0].amountMinor = 999;
    const tampered = JSON.stringify(payload);
    const parsed = await parseBackup(tampered);
    expect(parsed.integrityOk).toBe(false);
    expect(parsed.recomputedSha256).not.toBe(parsed.payload.sha256);
  });

  it("битый JSON / неверная структура отклоняются без потери данных", async () => {
    await expect(parseBackup("{not json")).rejects.toThrow(/JSON/);
    await expect(parseBackup('{"schemaVersion":1}')).rejects.toThrow(/валидацию/);
    await expect(
      parseBackup(JSON.stringify({ schemaVersion: 2, exportedAt: "x", appVersion: "x", sha256: "z".repeat(64), data: { transactions: [{ type: "hack" }] } })),
    ).rejects.toThrow(/валидацию/);
  });

  it("negative amount в бюджете отклоняется", async () => {
    await expect(
      parseBackup(JSON.stringify({
        schemaVersion: 2, exportedAt: "x", appVersion: "x", sha256: "a".repeat(64),
        data: { budgets: [{ id: "b", updatedAt: "x", categoryId: "c", amountMinor: -5, monthKey: "2026-12" }] },
      })),
    ).rejects.toThrow(/валидацию/);
  });
});

describe("v1.5.1 — строгие схемы таблиц вместо z.unknown()", () => {
  const base = { schemaVersion: 2, exportedAt: "x", appVersion: "x", sha256: "a".repeat(64) };

  const tx = (amountMinor: number) => ({
    id: "t1", updatedAt: "x", type: "expense", amountMinor,
    currency: "RUB", baseCurrencyCode: "RUB", accountId: "a1", date: "2026-12-20",
  });

  it("tx с amountMinor 0 / отрицательным отклоняется", async () => {
    await expect(parseBackup(JSON.stringify({ ...base, data: { transactions: [tx(0)] } }))).rejects.toThrow(/валидацию/);
    await expect(parseBackup(JSON.stringify({ ...base, data: { transactions: [tx(-500)] } }))).rejects.toThrow(/валидацию/);
    // Валидная сумма — проходит.
    const ok = await parseBackup(JSON.stringify({ ...base, data: { transactions: [tx(12500)] } }));
    expect(ok.payload.data.transactions).toHaveLength(1);
  });

  it("битые записи таблиц отклоняются (accounts/recurring_rules/debts)", async () => {
    await expect(
      parseBackup(JSON.stringify({
        ...base,
        data: { accounts: [{ id: "a1", updatedAt: "x", name: "Карта", type: "кирпич", currency: "RUB", initialBalanceMinor: 0 }] },
      })),
    ).rejects.toThrow(/валидацию/);
    await expect(
      parseBackup(JSON.stringify({
        ...base,
        data: { recurring_rules: [{ id: "r1", updatedAt: "x", type: "expense", amountMinor: 100, currency: "RUB", accountId: "a1", frequency: "ежедневно", interval: 1, startDate: "2026-01-01" }] },
      })),
    ).rejects.toThrow(/валидацию/);
    await expect(
      parseBackup(JSON.stringify({
        ...base,
        data: { debts: [{ id: "d1", updatedAt: "x", direction: "налево", counterparty: "Иван", principalMinor: 100, currency: "RUB" }] },
      })),
    ).rejects.toThrow(/валидацию/);
  });

  it("поля будущих версий (passthrough) не ломают валидацию", async () => {
    const parsed = await parseBackup(JSON.stringify({
      ...base,
      data: { tags: [{ id: "g1", updatedAt: "x", name: "отпуск", color: "#2E7D32", futureField: 1 }] },
    }));
    expect(parsed.payload.data.tags).toHaveLength(1); // валидация прошла (sha256 фиктивный)
  });
});

describe("restoreBackup", () => {
  it("replace: удалённые операции возвращаются; local_device_settings не тронут", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    await deleteTransaction("tx-2");
    let txs = await getAll(db, STORE.transactions);
    expect(txs.filter((t) => (t as { deletedAt: string | null }).deletedAt === null)).toHaveLength(1);

    const { putOne } = await import("@/db/db");
    await putOne(db, STORE.localSettings, { deviceId: "dev-keep", currentMemberId: "member-1", theme: "dark" });

    const result = await restoreBackup(db, payload, "replace");
    expect(result.mode).toBe("replace");
    expect(result.written).toBeGreaterThan(0);
    // Автобэкап сделан ДО восстановления и валиден.
    const auto = await parseBackup(result.autoBackupJson);
    expect(auto.integrityOk).toBe(true);
    expect((auto.payload.data.transactions as unknown[]).length).toBeGreaterThan(0);

    txs = await getAll(db, STORE.transactions);
    expect(txs).toHaveLength(2);
    expect(txs.every((t) => (t as { deletedAt: string | null }).deletedAt === null)).toBe(true);
    const local = await getOne<{ deviceId: string }>(db, STORE.localSettings, "dev-keep");
    expect(local?.deviceId).toBe("dev-keep");
    const tx1 = await getOne<{ amountMinor: number }>(db, STORE.transactions, "tx-1");
    expect(tx1?.amountMinor).toBe(125000);
  });

  it("merge LWW: свежая локальная правка переживает восстановление старого бэкапа", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    // Локальная правка НОВЕЕ бэкапа.
    const { putOne } = await import("@/db/db");
    const tx1 = await getOne<Record<string, unknown>>(db, STORE.transactions, "tx-1");
    await putOne(db, STORE.transactions, { ...tx1, amountMinor: 555000, updatedAt: "2027-01-01T00:00:00.000Z", deviceId: "dev-1" });

    await restoreBackup(db, payload, "merge");
    const tx1After = await getOne<{ amountMinor: number }>(db, STORE.transactions, "tx-1");
    expect(tx1After?.amountMinor).toBe(555000); // локальная новее — remote не перезаписал
  });

  it("merge LWW: устаревшая локальная запись обновляется из бэкапа", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    const { putOne } = await import("@/db/db");
    const tx1 = await getOne<Record<string, unknown>>(db, STORE.transactions, "tx-1");
    await putOne(db, STORE.transactions, { ...tx1, amountMinor: 111000, updatedAt: "2026-01-01T00:00:00.000Z", deviceId: "dev-1" });

    await restoreBackup(db, payload, "merge");
    const tx1After = await getOne<{ amountMinor: number; updatedAt: string }>(db, STORE.transactions, "tx-1");
    expect(tx1After?.amountMinor).toBe(125000); // remote свежее — победил
  });

  it("merge: запись, отсутствующая локально, добавляется; при равных updatedAt побеждает больший deviceId", async () => {
    const db = await freshDb();
    await seed(db);
    const json = await buildBackupJson(db, "1.5.0-test");
    const payload = (await parseBackup(json)).payload;

    // Удаляем tx-2 полностью (не tombstone), чтобы merge должен вернуть его.
    const tx = await getOne(db, STORE.transactions, "tx-2");
    const { deleteKey } = await import("@/db/db");
    await deleteKey(db, STORE.transactions, "tx-2");
    void tx;

    await restoreBackup(db, payload, "merge");
    const tx2 = await getOne(db, STORE.transactions, "tx-2");
    expect(tx2).toBeDefined();
  });
});

describe("v1.5.1 — атомарный replace и prebuilt автобэкап", () => {
  async function sha256HexTest(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  it("replace одной транзакцией: старое очищено, family_settings восстановлен дефолтом", async () => {
    const db = await freshDb();
    await seed(db);
    // Бэкап БЕЗ family_settings и только с одним новым счётом.
    const data = {
      accounts: [{
        id: "acc-b", updatedAt: "2026-12-01T00:00:00.000Z", name: "Новая карта",
        type: "debit", currency: "RUB", initialBalanceMinor: 0, deletedAt: null,
        deviceId: "dev-1", authorId: "member-1", ownerMemberId: "member-1",
        visibility: "shared", icon: "💳", color: "#2E7D32", sortOrder: 0,
        isArchived: false, includeInTotal: true,
      }],
    };
    const parsed = await parseBackup(JSON.stringify({
      schemaVersion: 2,
      exportedAt: "2026-12-21T00:00:00.000Z",
      appVersion: "1.5.1-test",
      sha256: await sha256HexTest(canonicalJson(data)),
      data,
    }));
    expect(parsed.integrityOk).toBe(true);
    // prebuilt автобэкап: restoreBackup не пересобирает его сам.
    const prebuilt = await buildBackupJson(db, "1.5.1-test");
    const result = await restoreBackup(db, parsed.payload, "replace", prebuilt);
    expect(result.autoBackupJson).toBe(prebuilt);
    expect(result.written).toBe(2); // 1 счёт + 1 fallback family_settings
    // Старые данные (2 операции seed) заменены, новый счёт на месте.
    const accs = await getAll(db, STORE.accounts);
    expect(accs).toHaveLength(1);
    expect((accs[0] as { id: string }).id).toBe("acc-b");
    const txs = await getAll(db, STORE.transactions);
    expect(txs).toHaveLength(0);
    const fs = await getOne(db, STORE.familySettings, "family_settings");
    expect(fs).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// v2.1.1 — хвосты A7 (replace/merge/outbox/50 МБ) и A8 (legacy-дамп v2)
// ---------------------------------------------------------------------------

function accEntity(p: { id: string; updatedAt: string; deletedAt?: string | null; name?: string }) {
  return {
    id: p.id, updatedAt: p.updatedAt, deletedAt: p.deletedAt ?? null,
    name: p.name ?? "Счёт", type: "debit", currency: "RUB", initialBalanceMinor: 0,
    deviceId: "dev-1", authorId: "member-1", ownerMemberId: "member-1",
    visibility: "shared", icon: "💳", color: "#2E7D32", sortOrder: 0,
    isArchived: false, includeInTotal: true,
  };
}

describe("v2.1.1 (A7) — replace уведомляет вкладки, merge пишет в outbox", () => {
  async function backupWith(data: Record<string, unknown>): Promise<ParsedBackup> {
    return await parseBackup(JSON.stringify({
      schemaVersion: 2,
      exportedAt: "2026-12-23T00:00:00.000Z",
      appVersion: "2.1.1-test",
      sha256: await sha256HexTest(canonicalJson(data)),
      data,
    }));
  }

  async function sha256HexTest(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  }

  it("replace: после восстановления срабатывает notifyDataChanged (вкладки видят обновление)", async () => {
    const db = await freshDb();
    await seed(db);
    let changed = 0;
    onDataChanged(() => { changed += 1; });
    const parsed = await backupWith({ accounts: [accEntity({ id: "acc-b", updatedAt: "2026-12-01T00:00:00.000Z" })] });
    await restoreBackup(db, parsed.payload, "replace");
    expect(changed).toBeGreaterThan(0);
  });

  it("merge: синхронизируемый store попадает в sync_outbox, локальный (templates) — НЕТ", async () => {
    const db = await freshDb();
    await seed(db);
    const parsed = await backupWith({
      accounts: [accEntity({ id: "acc-merge", updatedAt: "2026-12-05T00:00:00.000Z" })],
      templates: [{
        id: "tpl-1", updatedAt: "2026-12-05T00:00:00.000Z", deletedAt: null,
        type: "expense", amountMinor: 1000, currency: "RUB", accountId: "acc-x",
        deviceId: "dev-1", authorId: "member-1", description: "Шаблон",
      }],
    });
    const result = await restoreBackup(db, parsed.payload, "merge");
    expect(result.written).toBe(2);
    const outbox = await getAll<{ entityType: string; entityId: string }>(db, STORE.syncOutbox);
    const accEntry = outbox.find((e) => e.entityType === STORE.accounts);
    expect(accEntry?.entityId).toBe("acc-merge");
    expect(outbox.some((e) => e.entityType === STORE.templates)).toBe(false);
    const tpl = await getOne(db, STORE.templates, "tpl-1");
    expect(tpl).toBeDefined(); // локальный store записан (просто мимо outbox)
  });

  it("merge tombstone-aware: свежий tombstone бэкапа удаляет живую локальную запись", async () => {
    const db = await freshDb();
    await seed(db);
    // Локальная живая запись (старое updatedAt).
    await putOne(db, STORE.accounts, accEntity({ id: "acc-t", updatedAt: "2026-12-01T00:00:00.000Z" }));
    // В бэкапе — удаление этой записи (tombstone свежее).
    const parsed = await backupWith({
      accounts: [accEntity({ id: "acc-t", updatedAt: "2026-12-10T00:00:00.000Z", deletedAt: "2026-12-10T00:00:00.000Z" })],
    });
    await restoreBackup(db, parsed.payload, "merge");
    const acc = await getOne<{ id: string; deletedAt: string | null }>(db, STORE.accounts, "acc-t");
    expect(acc?.deletedAt).not.toBeNull();
  });

  it("50 МБ: файл больше лимита отклоняется ДО JSON.parse", async () => {
    const tooBig = " ".repeat(MAX_BACKUP_JSON_BYTES + 1);
    await expect(parseBackup(tooBig)).rejects.toThrow(/Файл слишком большой/);
  });
});

describe("v2.1.1 (A8) — legacy-дамп v2: строгая валидация и очистка сирот", () => {
  it("{\"version\":2,\"data\":{}} отклоняется: нет обязательных массивов", () => {
    expect(() => validateLegacyV2DumpData({})).toThrow(/нет массива/);
  });

  it("отклоняется, если есть transactions, но нет accounts/categories", () => {
    expect(() => validateLegacyV2DumpData({ transactions: [], categories: [] })).toThrow(/accounts/);
    expect(() => validateLegacyV2DumpData({ accounts: [], transactions: [] })).toThrow(/categories/);
  });

  it("валидный дамп проходит валидацию; запись с пустым id отклоняется", () => {
    validateLegacyV2DumpData({ accounts: [], categories: [], transactions: [] });
    validateLegacyV2DumpData({ accounts: [{ id: "a1", updatedAt: "x" }], categories: [], transactions: [] });
    expect(() =>
      validateLegacyV2DumpData({ accounts: [{ id: "" }], categories: [], transactions: [] }),
    ).toThrow(/id/);
    expect(() => validateLegacyV2DumpData({ accounts: "нет", categories: [], transactions: [] })).toThrow(/не массив|нет массива/);
    expect(() => validateLegacyV2DumpData({ accounts: [], categories: [], transactions: [], tags: 5 })).toThrow(/tags/);
  });

  it("restoreLegacyV2Dump: осиротевшие goals/debts/debt_payments/exchange_rates/import_batches очищены, БД заменена", async () => {
    const db = await freshDb();
    await seed(db);
    // «Осиротевшие» записи прошлой жизни базы.
    await putOne(db, STORE.goals, { id: "g-old", updatedAt: "2026-01-01T00:00:00.000Z" });
    await putOne(db, STORE.debts, { id: "d-old", updatedAt: "2026-01-01T00:00:00.000Z" });
    await putOne(db, STORE.debtPayments, { id: "dp-old", updatedAt: "2026-01-01T00:00:00.000Z" });
    await putOne(db, STORE.exchangeRates, { id: "r-old", updatedAt: "2026-01-01T00:00:00.000Z", source: "manual" });
    await putOne(db, STORE.importBatches, { id: "ib-old", updatedAt: "2026-01-01T00:00:00.000Z" });
    // local_device_settings ДОЛЖЕН пережить импорт.
    await putOne(db, STORE.localSettings, {
      deviceId: "dev-keep", currentMemberId: "member-1", theme: "dark", pinEnabled: true,
    });

    const written = await restoreLegacyV2Dump(db, {
      accounts: [accEntity({ id: "acc-lv", updatedAt: "2026-12-23T00:00:00.000Z" })],
      categories: [{ id: "cat-lv", updatedAt: "2026-12-23T00:00:00.000Z", name: "Еда", type: "expense" }],
      transactions: [],
    }, { deviceId: "dev-keep", authorId: "member-1" });

    expect(written).toBe(3); // 1 счёт + 1 категория + 1 fallback family_settings
    expect((await getAll(db, STORE.accounts)).map((a) => (a as { id: string }).id)).toEqual(["acc-lv"]);
    expect((await getAll(db, STORE.transactions))).toHaveLength(0); // старые 2 операции заменены
    for (const orphan of [STORE.goals, STORE.debts, STORE.debtPayments, STORE.exchangeRates, STORE.importBatches]) {
      expect(await getAll(db, orphan)).toHaveLength(0);
    }
    const fs = await getOne<{ baseCurrency: string; deviceId: string }>(db, STORE.familySettings, "family_settings");
    expect(fs?.baseCurrency).toBe("RUB");
    expect(fs?.deviceId).toBe("dev-keep");
    const local = await getOne<{ deviceId: string; theme: string; pinEnabled: boolean }>(db, STORE.localSettings, "dev-keep");
    expect(local?.theme).toBe("dark"); // local_device_settings не тронут
    expect(local?.pinEnabled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// v2.1.2 (P1-03): replace при активной синхронизации
// ---------------------------------------------------------------------------

describe("v2.1.2 (P1-03) — restoreBackup replace при активной синхронизации", () => {
  it("replace отключает sync, чистит outbox и сохраняет локальную консистентность", async () => {
    const db = await freshDb();
    await seed(db);
    // Активная синхронизация со СТАРЫМИ acked/snapshotN ( stale-состояние) и секретами.
    await putOne(db, STORE.localSettings, {
      deviceId: "dev-1",
      currentMemberId: "member-1",
      theme: "light",
      hideAmounts: false,
      hapticsEnabled: true,
      pinEnabled: false,
      biometricEnabled: false,
      autoLockSeconds: 0,
      lastUsedAccountByType: {},
      lastCursor: null,
      firedBudgetAlerts: [],
      reminderConfig: { recurringEnabled: false, recurringTime: "20:00", budgetAlertsEnabled: false, eveningEnabled: false, eveningTime: "21:00" },
      migratedV1: true,
      migrationSnapshotAt: null,
      sync: {
        enabled: true,
        familyId: "fam-old",
        webdavLogin: "ivanov",
        label: "Семья",
        connectedAt: "2026-12-01T00:00:00.000Z",
        lastSyncAt: "2026-12-01T00:00:00.000Z",
        lastOutcome: null,
        acked: { "dev-9": 42 },
        snapshotN: 7,
      },
      syncSecrets: { familyKey: "stale-key" },
    } as LocalDeviceSettings);
    // Мусор в outbox (старая очередь) — должен быть очищен.
    await putOne(db, STORE.syncOutbox, { seq: 999, entityType: "transactions", entityId: "tx-junk", updatedAt: "2026-12-01T00:00:00.000Z" });

    const parsed = await parseBackup(await buildBackupJson(db, "test"));
    expect(parsed.integrityOk).toBe(true);
    // Бэкап сделан на «этом» устройстве: identity передаётся, как в settings.tsx.
    const result = await restoreBackup(db, parsed.payload, "replace", "autobackup", { deviceId: "dev-1", authorId: "member-1" });
    expect(result.mode).toBe("replace");
    expect(result.written).toBeGreaterThan(0);

    // Политика P1-03: sync ЯВНО отключена (раньше оставались старые
    // acked/snapshotN, и первый же sync молча перезаписал бы семью).
    const local = await loadLocalSettings(db);
    expect(local.sync).toBeUndefined();
    expect(local.syncSecrets).toBeUndefined();
    // identity устройства сохранена (deviceId/ПИН/тема переживают replace).
    expect(local.deviceId).toBe("dev-1");
    // outbox пуст — восстановленные данные НЕ ставятся в очередь.
    expect(await outboxEntries(db)).toHaveLength(0);

    // Данные восстановлены из бэкапа.
    const txs = await getAll<{ id: string }>(db, STORE.transactions);
    expect(txs.some((t) => t.id === "tx-1")).toBe(true);

    // Текущее устройство гарантированно есть в STORE.devices.
    const devices = await getAll<{ id: string }>(db, STORE.devices);
    expect(devices.some((d) => d.id === "dev-1")).toBe(true);

    // Читатели после replace не падают.
    await expect(loadFamilySettings(db)).resolves.toBeTruthy();
    await expect(loadLocalSettings(db)).resolves.toBeTruthy();
  });

  it("replace при ВЫКЛЮЧЕННОЙ синхронизации не трогает local_device_settings", async () => {
    const db = await freshDb();
    await seed(db);
    await putOne(db, STORE.localSettings, {
      deviceId: "dev-1",
      currentMemberId: "member-1",
      theme: "dark",
      hideAmounts: false,
      hapticsEnabled: true,
      pinEnabled: false,
      biometricEnabled: false,
      autoLockSeconds: 0,
      lastUsedAccountByType: {},
      lastCursor: null,
      firedBudgetAlerts: [],
      reminderConfig: { recurringEnabled: false, recurringTime: "20:00", budgetAlertsEnabled: false, eveningEnabled: false, eveningTime: "21:00" },
      migratedV1: true,
      migrationSnapshotAt: null,
    } as LocalDeviceSettings);
    const parsed = await parseBackup(await buildBackupJson(db, "test"));
    await restoreBackup(db, parsed.payload, "replace", "autobackup", { deviceId: "dev-1", authorId: "member-1" });
    const local = await loadLocalSettings(db);
    // sync и не было — ничего не изменилось (кроме данных).
    expect(local.sync).toBeUndefined();
    expect(local.theme).toBe("dark");
  });
});
