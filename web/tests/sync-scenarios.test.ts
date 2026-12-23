/**
 * T2.7 — стресс-сценарии синхронизации на 3+ устройствах: симуляция на
 * in-memory «Диске» (транспорт с реальной семантикой WebDAV: PROPFIND
 * Depth:1 отдаёт КАТАЛОГИ, PUT/GET/DELETE — файлы) и изолированных
 * fake-indexeddb-фабриках — по одной на «устройство».
 *
 * Сценарии из ТЗ: офлайн-гонка, правка vs удаление, повтор-платёж, обрыв
 * на большом батче, два устройства одного участника, компактация с кворумом
 * (в т.ч. isRevoked), дрейф часов.
 */
import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  STORE,
  ensureMigrated,
  getAll,
  getOne,
  loadLocalSettings,
  openDb,
  outboxEntries,
  putOne,
} from "@/db/db";
import {
  applyDueRecurring,
  collectDueRecurring,
  deleteTransaction,
  invalidateTxSnapshot,
  listDevices,
  listTransactions,
  revokeDevice,
  saveAccount,
  saveCategory,
  saveDevice,
  saveRecurringRule,
  saveTransaction,
  setDb,
  setRepoContext,
} from "@/db/repo";
import { Account, FamilySettings, Transaction } from "@/db/schema";
import { decryptFromFamily, encryptForFamily, generateFamilyKey, syncAad, utf8Bytes } from "@/domain/sync/crypto";
import { batchPath, parseBatchFile, pointerPath, snapshotPath } from "@/domain/sync/batches";
import { SyncTransport, TransportResponse } from "@/domain/sync/webdav";
import {
  COMPACT_AFTER_BATCHES,
  MAX_ACTIVE_DEVICES,
  MAX_PULL_BATCHES,
  SECRET_FAMILY_KEY,
  SECRET_GDRIVE_REFRESH_TOKEN,
  SECRET_GDRIVE_ROOT_FOLDER_ID,
  SECRET_WEBDAV_CREDS,
  SecretStore,
  SyncRunResult,
  buildConnectionCode,
  connectNewFamily,
  countCloudActiveDevices,
  credsBase64,
  ensureDirs,
  joinFamily,
  parseConnectionCode,
  runSync,
} from "@/domain/sync/service";

// ---------------------------------------------------------------------------
// In-memory «Диск» — реальная семантика WebDAV
// ---------------------------------------------------------------------------

interface FakeDisk {
  files: Map<string, Uint8Array>;
  transport: SyncTransport;
}

function createFakeDisk(): FakeDisk {
  const files = new Map<string, Uint8Array>(); // файлы: "Kaznachei/<fam>/..."
  const dirs = new Set<string>();
  const norm = (p: string) => p.replace(/\/+$/, "");
  const transport: SyncTransport = {
    async request(method: string, path: string, body?: Uint8Array): Promise<TransportResponse> {
      const p = norm(path);
      // v1.6.1: «сервер» всегда отвечает корректным HTTP Date (эталон времени):
      // дрейф устройства считается как server Date − локальные часы.
      const dateMs = Date.now();
      switch (method) {
        case "MKCOL": {
          if (dirs.has(p)) return { status: 405, dateMs };
          dirs.add(p);
          return { status: 201, dateMs };
        }
        case "PUT": {
          files.set(p, body ?? new Uint8Array());
          return { status: 201, dateMs };
        }
        case "GET": {
          const f = files.get(p);
          if (f === undefined) return { status: 404, dateMs };
          return { status: 200, body: f, dateMs };
        }
        case "DELETE": {
          if (files.delete(p)) return { status: 204, dateMs };
          return { status: 404, dateMs };
        }
        case "PROPFIND": {
          // Depth:1 — прямые дети коллекции (и каталоги, и файлы).
          const base = p === "" ? "" : `${p}/`;
          const children = new Set<string>();
          for (const key of files.keys()) {
            if (key.startsWith(base)) children.add(base + key.slice(base.length).split("/")[0]);
          }
          for (const d of dirs) {
            if (d.startsWith(base)) children.add(base + d.slice(base.length).split("/")[0]);
          }
          const xml = `<d:multistatus xmlns:d="DAV:">${Array.from(children)
            .map((c) => `<d:response><d:href>/${c}</d:href></d:response>`)
            .join("")}</d:multistatus>`;
          return { status: 207, body: utf8Bytes(xml), dateMs };
        }
        default:
          return { status: 0, error: `Метод ${method} запрещён` };
      }
    },
  };
  return { files, transport };
}

// ---------------------------------------------------------------------------
// «Устройства»: изолированная IndexedDB на каждое
// ---------------------------------------------------------------------------

interface DeviceSession {
  label: string;
  db: IDBDatabase;
  deviceId: string;
  memberId: string;
  secrets: SecretStore;
}

function memSecrets(): SecretStore {
  const map = new Map<string, string>();
  return {
    async get(key) {
      return map.get(key) ?? null;
    },
    async set(key, value) {
      map.set(key, value);
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

async function makeDevice(disk: FakeDisk, label: string): Promise<DeviceSession> {
  // Полностью изолированная БД: новая фабрика fake-indexeddb.
  (globalThis as { indexedDB: unknown }).indexedDB = new IDBFactory();
  const db = await openDb();
  setDb(db);
  await ensureMigrated(db, { platform: "web" });
  const local = await loadLocalSettings(db);
  setRepoContext({ deviceId: local.deviceId, authorId: local.currentMemberId, baseCurrency: "RUB" });
  return { label, db, deviceId: local.deviceId, memberId: local.currentMemberId, secrets: memSecrets() };
}

/** Смена профиля устройства (T2.4): currentMemberId + Device.memberId. */
async function switchMember(session: DeviceSession, memberId: string): Promise<void> {
  applyDevice(session);
  const local = await loadLocalSettings(session.db);
  await putOne(session.db, STORE.localSettings, { ...local, currentMemberId: memberId });
  session.memberId = memberId;
  applyDevice(session);
}

/** Глобальный repo-контекст = это устройство (для saveTransaction и т.п.). */
function applyDevice(session: DeviceSession): void {
  setDb(session.db);
  setRepoContext({ deviceId: session.deviceId, authorId: session.memberId, baseCurrency: "RUB" });
}

function runDeps(
  session: DeviceSession,
  disk: FakeDisk,
  familyId: string,
  opts: { nowIso?: string; transport?: SyncTransport } = {},
) {
  return {
    db: session.db,
    transport: opts.transport ?? disk.transport,
    secrets: session.secrets,
    identity: { deviceId: session.deviceId, memberId: session.memberId },
    config: { familyId, webdavLogin: "ivanov", label: "Наша семья" },
    ...(opts.nowIso ? { nowIso: opts.nowIso } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Прогон синка с проверкой статуса. */
async function sync(
  session: DeviceSession,
  disk: FakeDisk,
  familyId: string,
  opts?: { nowIso?: string; transport?: SyncTransport },
): Promise<SyncRunResult> {
  const res = await runSync(runDeps(session, disk, familyId, opts));
  if (res.status === "error") throw new Error(`sync(${session.label}) failed: ${res.error}`);
  return res;
}

const sleep2 = () => sleep(4);

// ---------------------------------------------------------------------------
// Подключение семьи (A создаёт, остальные подключаются по коду KAZ1)
// ---------------------------------------------------------------------------

async function setupFamily(
  disk: FakeDisk,
  sessions: DeviceSession[],
  opts: { nowIsoByLabel?: Record<string, string> } = {},
): Promise<string> {
  const [a] = sessions;
  await a.secrets.set(SECRET_WEBDAV_CREDS, credsBase64("ivanov", "app-password"));
  const { familyId } = await connectNewFamily({
    db: a.db,
    transport: disk.transport,
    secrets: a.secrets,
    identity: { deviceId: a.deviceId, memberId: a.memberId },
    webdavLogin: "ivanov",
    webdavPassword: "app-password",
    label: "Наша семья",
  });
  for (const s of sessions.slice(1)) {
    const familyKey = await a.secrets.get("sync:family_key");
    const code = `KAZ1.${Buffer.from(
      JSON.stringify({
        v: 1,
        familyId,
        familyKey,
        webdavLogin: "ivanov",
        webdavPassword: "app-password",
        label: "Наша семья",
      }),
      "utf8",
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")}`;
    await s.secrets.set(SECRET_WEBDAV_CREDS, credsBase64("ivanov", "app-password"));
    await joinFamily(
      {
        db: s.db,
        transport: disk.transport,
        secrets: s.secrets,
        identity: { deviceId: s.deviceId, memberId: s.memberId },
        webdavLogin: "ivanov",
        webdavPassword: "app-password",
        label: "Наша семья",
        ...(opts.nowIsoByLabel?.[s.label] ? { nowIso: opts.nowIsoByLabel[s.label] } : {}),
      },
      code,
    );
  }
  return familyId;
}

const firstAccount = async (session: DeviceSession): Promise<Account> => {
  const accs = await getAll<Account>(session.db, STORE.accounts);
  return accs[0];
};

// ---------------------------------------------------------------------------
// Сценарии T2.7
// ---------------------------------------------------------------------------

describe("T2.7 сценарии синхронизации", () => {
  it("1. Офлайн-гонка: по 11 операций на двух телефонах — на всех устройствах сходятся все 22", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Телефон мужа");
    const b = await makeDevice(disk, "Телефон жены");
    const familyId = await setupFamily(disk, [a, b]);

    // Офлайн на каждом: 10 трат + 1 перевод (+1 категория).
    applyDevice(a);
    const catA = await saveCategory({ name: "Муж-категория", type: "expense", icon: "M", color: "#F9A825" });
    const accA = await firstAccount(a);
    const accA2 = await saveAccount({ name: "Наличные мужа", type: "cash", currency: "RUB" });
    for (let i = 0; i < 10; i++) {
      await saveTransaction({ type: "expense", amountMinor: 1000 + i, currency: "RUB", accountId: accA.id, categoryId: catA.id, date: "2026-01-05", description: `муж ${i}` });
    }
    await saveTransaction({ type: "transfer", amountMinor: 5000, currency: "RUB", accountId: accA.id, toAccountId: accA2.id, feeMinor: 100, toAmountMinor: 5000, categoryId: null, date: "2026-01-05", description: "" });

    applyDevice(b);
    const catB = await saveCategory({ name: "Жена-категория", type: "expense", icon: "W", color: "#0EA5E9" });
    const accB = await firstAccount(b);
    const accB2 = await saveAccount({ name: "Наличные жены", type: "cash", currency: "RUB" });
    for (let i = 0; i < 10; i++) {
      await saveTransaction({ type: "expense", amountMinor: 2000 + i, currency: "RUB", accountId: accB.id, categoryId: catB.id, date: "2026-01-05", description: `жена ${i}` });
    }
    await saveTransaction({ type: "transfer", amountMinor: 7000, currency: "RUB", accountId: accB.id, toAccountId: accB2.id, feeMinor: 0, toAmountMinor: 7000, categoryId: null, date: "2026-01-05", description: "" });

    // Включили сеть: A → B → A.
    const r1 = await sync(a, disk, familyId);
    const r2 = await sync(b, disk, familyId);
    const r3 = await sync(a, disk, familyId);
    expect(r1.pushed).toBeGreaterThanOrEqual(11);
    expect(r2.pulled).toBeGreaterThanOrEqual(11);
    expect(r3.pulled).toBeGreaterThanOrEqual(12);

    // Сходимость: одинаковый набор операций (id+сумма) и одинаковые счета.
    applyDevice(a);
    const txA = (await listTransactions({})).map((t) => `${t.id}:${t.amountMinor}`).sort();
    applyDevice(b);
    const txB = (await listTransactions({})).map((t) => `${t.id}:${t.amountMinor}`).sort();
    expect(txA.length).toBeGreaterThanOrEqual(22);
    expect(txA).toEqual(txB);
    const accsA = (await getAll<Account>(a.db, STORE.accounts)).map((x) => `${x.id}:${x.updatedAt}`).sort();
    const accsB = (await getAll<Account>(b.db, STORE.accounts)).map((x) => `${x.id}:${x.updatedAt}`).sort();
    expect(accsA).toEqual(accsB);
  }, 30000);

  it("2. Правка vs удаление: состояния идентичны на обоих устройствах", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const acc = await firstAccount(a);
    const tx = await saveTransaction({ type: "expense", amountMinor: 10000, currency: "RUB", accountId: acc.id, date: "2026-01-06", description: "ресторан" });
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);

    // Жена офлайн удаляет (раньше), муж офлайн правит сумму (позже).
    applyDevice(b);
    await deleteTransaction(tx.id);
    await sleep2();
    applyDevice(a);
    await saveTransaction({ type: "expense", amountMinor: 20000, currency: "RUB", accountId: acc.id, date: "2026-01-06", description: "ресторан" }, tx.id);

    // Синхронизация: LWW выбирает правку (tombstone жены старее).
    await sync(b, disk, familyId);
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);
    await sync(a, disk, familyId);

    applyDevice(a);
    const aTx = (await listTransactions({})).find((t) => t.id === tx.id);
    applyDevice(b);
    const bTx = (await listTransactions({})).find((t) => t.id === tx.id);
    expect(aTx).toBeDefined();
    expect(aTx!.amountMinor).toBe(20000);
    expect(bTx).toBeDefined();
    expect(bTx!.amountMinor).toBe(20000);
    expect(aTx!.updatedAt).toBe(bTx!.updatedAt);
  }, 30000);

  it("2a. A1-регресс: батч-1 (10:00) проиграл локальным 12:00 — батч-2 (11:00) НЕ затирает 12:00", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    // 09:00 — муж создаёт операцию, устройства сходятся.
    applyDevice(a);
    const acc = await firstAccount(a);
    const tx = await saveTransaction({ type: "expense", amountMinor: 1000, currency: "RUB", accountId: acc.id, date: "2026-06-01", description: "кофе" });
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);

    // Жена правит дважды, оба батча копятся на Диске, пока муж офлайн.
    await sleep2();
    applyDevice(b);
    await saveTransaction({ type: "expense", amountMinor: 2000, currency: "RUB", accountId: acc.id, date: "2026-06-01", description: "кофе 10:00" }, tx.id);
    await sync(b, disk, familyId); // батч-1 = 10:00
    await sleep2();
    await saveTransaction({ type: "expense", amountMinor: 3000, currency: "RUB", accountId: acc.id, date: "2026-06-01", description: "кофе 11:00" }, tx.id);
    await sync(b, disk, familyId); // батч-2 = 11:00

    // Муж офлайн правит ту же операцию — самая свежая версия (12:00).
    await sleep2();
    applyDevice(a);
    await saveTransaction({ type: "expense", amountMinor: 4000, currency: "RUB", accountId: acc.id, date: "2026-06-01", description: "кофе 12:00" }, tx.id);

    // Один цикл: push своей правки + pull ОБОИХ батчей жены.
    const res = await sync(a, disk, familyId);
    expect(res.pulled).toBeGreaterThanOrEqual(2);

    applyDevice(a);
    invalidateTxSnapshot(); // кэш снимка глобальный — после смены БД устройства сбрасываем
    const aTx = (await listTransactions({})).find((t) => t.id === tx.id);
    expect(aTx).toBeDefined();
    // A1-регресс: раньше батч-1 (10:00), проиграв локальным 12:00, всё равно
    // подменял локальный контекст в merge-карте, и батч-2 (11:00) ложным
    // образом «выигрывал» у подставленной 10:00 — свежая правка 12:00
    // затиралась версией 11:00.
    expect(aTx!.amountMinor).toBe(4000);
    expect(aTx!.description).toBe("кофе 12:00");

    // Версия жены не изменилась (правка мужа ещё не оттянулась к ней).
    applyDevice(b);
    invalidateTxSnapshot();
    const bTx = (await listTransactions({})).find((t) => t.id === tx.id);
    expect(bTx!.amountMinor).toBe(3000);
  }, 30000);

  it("3. Регулярный платёж: правило синхронизировано, аренда применена дважды офлайн — осталась одна", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const acc = await firstAccount(a);
    const rule = await saveRecurringRule({
      type: "expense",
      amountMinor: 4000000,
      currency: "RUB",
      accountId: acc.id,
      categoryId: null,
      description: "Аренда",
      frequency: "monthly",
      interval: 1,
      dayOfMonth: 1,
      startDate: "2026-01-01",
      endDate: null,
    });
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);

    // Оба устройства утром 1-го в офлайне применяют правило (детерминированный id).
    applyDevice(a);
    await applyDueRecurring(await collectDueRecurring("2026-01-01"));
    applyDevice(b);
    await applyDueRecurring(await collectDueRecurring("2026-01-01"));

    await sync(a, disk, familyId);
    await sync(b, disk, familyId);
    await sync(a, disk, familyId);

    applyDevice(a);
    const aRent = (await listTransactions({})).filter((t) => t.recurringRuleId === rule.id);
    applyDevice(b);
    const bRent = (await listTransactions({})).filter((t) => t.recurringRuleId === rule.id);
    expect(aRent).toHaveLength(1);
    expect(bRent).toHaveLength(1);
    expect(aRent[0].id).toBe(bRent[0].id);
    expect(aRent[0].amountMinor).toBe(4000000);
  }, 30000);

  it("4. Обрыв связи на большом батче: outbox не теряется, после повтора без дублей", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const acc = await firstAccount(a);
    for (let i = 0; i < 600; i++) {
      await saveTransaction({ type: "expense", amountMinor: 100 + i, currency: "RUB", accountId: acc.id, date: "2026-01-07", description: `bulk ${i}` });
    }
    const initialOutbox = (await outboxEntries(a.db)).length;
    expect(initialOutbox).toBeGreaterThanOrEqual(600);

    // Обрыв на ПЕРВОМ PUT батча: runSync возвращает error, outbox цел.
    let broken = false;
    const flaky: SyncTransport = {
      async request(method, path, body) {
        if (!broken && method === "PUT" && path.includes("batches/")) {
          broken = true;
          return { status: 0, error: "сеть оборвалась посреди push" };
        }
        return disk.transport.request(method, path, body);
      },
    };
    const r1 = await runSync(runDeps(a, disk, familyId, { transport: flaky }));
    expect(r1.status).toBe("error");
    expect(r1.error).toContain("сеть оборвалась");
    expect((await outboxEntries(a.db)).length).toBe(initialOutbox);

    // Повтор: тот же батч-файл (перезапись без дублей), затем остаток очереди.
    const r2 = await sync(a, disk, familyId);
    expect(r2.status).toBe("ok");
    expect(r2.pushed).toBeGreaterThanOrEqual(499);
    expect(broken).toBe(true);
    let guard = 0;
    while ((await outboxEntries(a.db)).length > 0 && guard++ < 5) {
      await sync(a, disk, familyId);
    }
    expect((await outboxEntries(a.db))).toHaveLength(0);

    // Получатель: все 600 без дублей.
    await sync(b, disk, familyId);
    applyDevice(b);
    const txs = (await listTransactions({})).filter((t) => t.description?.startsWith("bulk "));
    expect(txs).toHaveLength(600);
    expect(new Set(txs.map((t) => t.id)).size).toBe(600);
  }, 40000);

  it("5. Два устройства одного участника: один authorId, разные deviceId", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Телефон мужа");
    const b = await makeDevice(disk, "Ноутбук мужа");
    const c = await makeDevice(disk, "Телефон жены");
    const familyId = await setupFamily(disk, [a, b, c]);

    // Ноутбук мужа ведёт ТЕМ ЖЕ участником, что и телефон мужа.
    await switchMember(b, a.memberId);
    applyDevice(b);
    const bLocal = await loadLocalSettings(b.db);
    const bDevice = (await listDevices()).find((d) => d.id === bLocal.deviceId);
    expect(bDevice).toBeDefined();
    await saveDevice({ id: bDevice!.id, memberId: a.memberId });
    await sync(b, disk, familyId);

    // Оба устройства мужа добавляют траты офлайн.
    applyDevice(a);
    const accA = await firstAccount(a);
    await saveTransaction({ type: "expense", amountMinor: 111, currency: "RUB", accountId: accA.id, date: "2026-01-08", description: "с телефона" });
    await sync(a, disk, familyId);
    applyDevice(b);
    const accB = await firstAccount(b);
    await saveTransaction({ type: "expense", amountMinor: 222, currency: "RUB", accountId: accB.id, date: "2026-01-08", description: "с ноутбука" });
    await sync(b, disk, familyId);
    await sync(c, disk, familyId);
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);
    await sync(c, disk, familyId);

    applyDevice(c);
    const fromPhone = (await listTransactions({})).find((t) => t.description === "с телефона");
    const fromLaptop = (await listTransactions({})).find((t) => t.description === "с ноутбука");
    expect(fromPhone).toBeDefined();
    expect(fromLaptop).toBeDefined();
    expect(fromPhone!.authorId).toBe(a.memberId);
    expect(fromLaptop!.authorId).toBe(a.memberId);
    expect(fromPhone!.deviceId).not.toBe(fromLaptop!.deviceId);
    expect(fromPhone!.deviceId).toBe(a.deviceId);
    expect(fromLaptop!.deviceId).toBe(b.deviceId);
  }, 40000);

  it(`6. Компактация: батчи не удаляются без кворума; isRevoked-устройство не блокирует`, async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    // Третье устройство: подключено (join), затем молчит — как забытый планшет.
    const c = await makeDevice(disk, "Планшет (забыт)");
    const familyId = await setupFamily(disk, [a, b, c]);

    // (COMPACT_AFTER_BATCHES + 2) батчей от устройства A.
    applyDevice(a);
    const acc = await firstAccount(a);
    for (let i = 0; i < COMPACT_AFTER_BATCHES + 2; i++) {
      await saveTransaction({ type: "expense", amountMinor: 1000, currency: "RUB", accountId: acc.id, date: "2026-01-09", description: `r${i}` });
      await sync(a, disk, familyId);
    }
    // B всё прочитал и подтвердил (acks).
    for (let i = 0; i < COMPACT_AFTER_BATCHES + 2; i++) {
      await sync(b, disk, familyId);
    }

    // Компактация ЗАБЛОКИРОВАНА: указатель «планшета» не покрывает новые батчи.
    const before = await sync(a, disk, familyId);
    expect(before.compacted).toBe(0);
    const dir = `Kaznachei/${familyId}`;
    const batchFiles = () => Array.from(disk.files.keys()).filter((k) => k.startsWith(`${dir}/batches/`));
    expect(batchFiles().length).toBeGreaterThanOrEqual(COMPACT_AFTER_BATCHES);

    // A помечает планшет отозванным (isRevoked) — синк распространяет Device.
    applyDevice(a);
    const allDevices = await getAll<{ id: string; isRevoked?: boolean }>(a.db, STORE.devices);
    expect(allDevices.find((d) => d.id === c.deviceId)).toBeDefined();
    await revokeDevice(c.deviceId);
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);

    // Теперь кворум = {A, B}: компактация проходит.
    // v1.6.1: сжать батчи может ЛЮБОЕ устройство, первым увидевшее полный
    // кворум acks (исправленный acked[b.deviceId] — раньше у компактящего
    // устройства проверялся чужой ключ, и B не мог начать компактацию).
    // Поэтому проверяем ИТОГ: снапшот создан, все батчи удалены.
    const after = await sync(a, disk, familyId);
    expect(after.status).toBe("ok");
    expect(Array.from(disk.files.keys()).some((k) => /^Kaznachei\/[^/]+\/snapshot-\d{12}\.json$/.test(k))).toBe(true);
    expect(batchFiles()).toHaveLength(0);

    // Данные не потеряны: у B всё сходится с A.
    await sync(b, disk, familyId);
    applyDevice(a);
    const txA = (await listTransactions({})).map((t) => t.id).sort();
    applyDevice(b);
    const txB = (await listTransactions({})).map((t) => t.id).sort();
    expect(txA).toEqual(txB);
  }, 120000);

  it("7. Дрейф часов: +10 минут на одном телефоне — приложение замечает по HTTP Date сервера, данные сходятся", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    // Часы B «спешат» на 10 минут (время устройства = now + 10 мин).
    // v1.6.1: дрейф считается по HTTP Date сервера (сервер = эталон),
    // а не по createdAt офлайн-батчей: месячный офлайн-батч больше не
    // даёт ложный «дрейф в 30 дней».
    const skewedIso = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(b);
    const accB = await firstAccount(b);
    await saveTransaction({ type: "expense", amountMinor: 333, currency: "RUB", accountId: accB.id, date: "2026-01-10", description: "кофе" });
    // B синкается со «спешащими» часами: серверное время на 10 мин МЕНЬШЕ.
    const resB = await sync(b, disk, familyId, { nowIso: skewedIso });
    expect(resB.driftMs).not.toBeNull();
    expect(Math.abs(resB.driftMs! + 10 * 60 * 1000)).toBeLessThan(60_000);

    // У A часы верные — дрейфа нет (порог 120 с).
    const resA = await sync(a, disk, familyId);
    expect(resA.driftMs).toBeNull();

    // Данные всё равно сошлись (LWW устойчив к дрейфу).
    applyDevice(a);
    const txA = (await listTransactions({})).find((t) => t.description === "кофе");
    expect(txA).toBeDefined();
    expect(txA!.amountMinor).toBe(333);
  }, 30000);

  // -------------------------------------------------------------------------
  // v1.6.1 (а): компактация, когда батчи писали ОБА устройства A и B —
  // у компактящего устройства проверяется acked[b.deviceId] (батчи АВТОРА),
  // а не acked[d.id] (свои записанные) — баг v1.6.0 давал ложный кворум.
  // -------------------------------------------------------------------------
  it("8. Компактация при батчах от ОБОИХ устройств: кворум честный, снапшот полный", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const accA = await firstAccount(a);
    for (let i = 0; i < COMPACT_AFTER_BATCHES / 2; i++) {
      await saveTransaction({ type: "expense", amountMinor: 100 + i, currency: "RUB", accountId: accA.id, date: "2026-01-11", description: `от-${i}` });
      await sync(a, disk, familyId);
    }
    applyDevice(b);
    const accB = await firstAccount(b);
    for (let i = 0; i < COMPACT_AFTER_BATCHES / 2; i++) {
      await saveTransaction({ type: "expense", amountMinor: 200 + i, currency: "RUB", accountId: accB.id, date: "2026-01-11", description: `б-${i}` });
      await sync(b, disk, familyId);
    }
    // Оба подтверждают всё написанное друг другом.
    await sync(a, disk, familyId);
    await sync(b, disk, familyId);
    await sync(a, disk, familyId);

    const dir = `Kaznachei/${familyId}`;
    const snapshotExists = Array.from(disk.files.keys()).some((k) => /^Kaznachei\/[^/]+\/snapshot-\d{12}\.json$/.test(k));
    expect(snapshotExists).toBe(true);
    const batchFiles = Array.from(disk.files.keys()).filter((k) => k.startsWith(`${dir}/batches/`));
    expect(batchFiles).toHaveLength(0);

    // Новое устройство получает ОПЕРАЦИИ ОБОИХ авторов из снапшота.
    const c = await makeDevice(disk, "Ребёнок");
    await joinFrom(disk, a, c, familyId);
    applyDevice(c);
    const txC = (await listTransactions({})).map((t) => t.description).sort();
    expect(txC.some((d) => d.startsWith("от-"))).toBe(true);
    expect(txC.some((d) => d.startsWith("б-"))).toBe(true);
    expect(txC).toHaveLength(COMPACT_AFTER_BATCHES);
  }, 120000);

  // -------------------------------------------------------------------------
  // v1.6.1 (б): ДВЕ последовательные компактации + новое устройство C —
  // snapshot-(N+1) обязан наследовать сущности snapshot-N (раньше после
  // второй компактации старые данные терялись для новых устройств).
  // -------------------------------------------------------------------------
  it("9. Две компактации подряд: сущности snapshot-1 живут в snapshot-2 и достаются устройству C", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const acc = await firstAccount(a);
    // 1-я волна: r0 — самая первая операция, дальше не переписывается.
    await saveTransaction({ type: "expense", amountMinor: 7777, currency: "RUB", accountId: acc.id, date: "2026-01-12", description: "r0" });
    await sync(a, disk, familyId);
    for (let i = 1; i < COMPACT_AFTER_BATCHES + 1; i++) {
      await saveTransaction({ type: "expense", amountMinor: 1000, currency: "RUB", accountId: acc.id, date: "2026-01-12", description: `w1-${i}` });
      await sync(a, disk, familyId);
    }
    for (let i = 0; i < COMPACT_AFTER_BATCHES + 2; i++) await sync(b, disk, familyId);
    await sync(a, disk, familyId); // компактация 1 → snapshot-1
    const snap1 = Array.from(disk.files.keys()).filter((k) => /snapshot-\d{12}\.json$/.test(k));
    expect(snap1).toHaveLength(1);

    // 2-я волна: только НОВЫЕ операции; r0 больше никем не пишется.
    for (let i = 0; i < COMPACT_AFTER_BATCHES + 2; i++) {
      await saveTransaction({ type: "expense", amountMinor: 1500, currency: "RUB", accountId: acc.id, date: "2026-01-13", description: `w2-${i}` });
      await sync(a, disk, familyId);
    }
    for (let i = 0; i < COMPACT_AFTER_BATCHES + 3; i++) await sync(b, disk, familyId);
    await sync(a, disk, familyId); // компактация 2 → snapshot-2
    // Старый снапшот остаётся на Диске (история), новый — с номером +1.
    const snapNs = Array.from(disk.files.keys())
      .map((k) => /snapshot-(\d{12})\.json$/.exec(k)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    expect(snapNs).toContain(2);
    expect(Math.max(...snapNs)).toBe(2);
    const dir = `Kaznachei/${familyId}`;
    expect(Array.from(disk.files.keys()).filter((k) => k.startsWith(`${dir}/batches/`))).toHaveLength(0);

    // Устройство C подключается ПОСЛЕ двух компактаций: r0 обязан дожить
    // (раньше он жил только в snapshot-1 и терялся в snapshot-2).
    const c = await makeDevice(disk, "Ребёнок");
    await joinFrom(disk, a, c, familyId);
    applyDevice(c);
    const txC = (await listTransactions({})).find((t) => t.description === "r0");
    expect(txC).toBeDefined();
    expect(txC!.amountMinor).toBe(7777);
    expect((await listTransactions({})).some((t) => t.description === "w2-0")).toBe(true);
  }, 180000);

  // -------------------------------------------------------------------------
  // v1.6.1 (в): > MAX_PULL_BATCHES батчей — фильтр применённых/своих идёт ДО
  // slice, лента дозагружается за несколько циклов, данные сходятся.
  // -------------------------------------------------------------------------
  it(`10. ${MAX_PULL_BATCHES + 5} батчей: новое устройство сходится за несколько циклов`, async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Муж");
    const b = await makeDevice(disk, "Жена");
    const familyId = await setupFamily(disk, [a, b]);

    applyDevice(a);
    const acc = await firstAccount(a);
    const total = MAX_PULL_BATCHES + 5;
    for (let i = 0; i < total; i++) {
      await saveTransaction({ type: "expense", amountMinor: i + 1, currency: "RUB", accountId: acc.id, date: "2026-01-14", description: `m${i}` });
      await sync(a, disk, familyId);
    }

    // B подключается, когда на Диске уже total батчей.
    const c = await makeDevice(disk, "Ребёнок");
    await joinFrom(disk, a, c, familyId);
    applyDevice(c);
    for (let i = 0; i < 3; i++) await sync(c, disk, familyId);
    const txC = (await listTransactions({})).filter((t) => t.description.startsWith("m"));
    expect(txC).toHaveLength(total);
  }, 240000);
});

/** Подключение нового «устройства» к семье по коду первого (как на UI). */
async function joinFrom(
  disk: FakeDisk,
  host: DeviceSession,
  guest: DeviceSession,
  familyId: string,
): Promise<void> {
  const familyKey = await host.secrets.get("sync:family_key");
  const code = `KAZ1.${Buffer.from(
    JSON.stringify({
      v: 1,
      familyId,
      familyKey,
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    }),
    "utf8",
  )
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")}`;
  await guest.secrets.set(SECRET_WEBDAV_CREDS, credsBase64("ivanov", "app-password"));
  await joinFamily(
    {
      db: guest.db,
      transport: disk.transport,
      secrets: guest.secrets,
      identity: { deviceId: guest.deviceId, memberId: guest.memberId },
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    },
    code,
  );
}

// ---------------------------------------------------------------------------
// v1.7.0 (хвост ревью v1.6.1): лимит MAX_ACTIVE_DEVICES — по ДАННЫМ ОБЛАКА
// (pointers/ + снапшот), ДО сохранения ключа семьи и первого push
// ---------------------------------------------------------------------------

/** Пишет «призрачный» указатель устройства на диск (зашифрованный familyKey). */
async function putGhostPointer(
  disk: FakeDisk,
  familyId: string,
  familyKey: string,
  deviceId: string,
): Promise<void> {
  const pointer = {
    v: 1 as const,
    kind: "pointer" as const,
    deviceId,
    lastSeenAt: new Date().toISOString(),
    acked: {},
    snapshotN: 0,
  };
  const rel = pointerPath(deviceId);
  const envelope = await encryptForFamily(familyKey, JSON.stringify(pointer), syncAad(familyId, rel));
  disk.files.set(`Kaznachei/${familyId}/${rel}`, utf8Bytes(JSON.stringify(envelope)));
}

describe("v1.7.0 joinFamily: облачный лимит устройств", () => {
  it("10 указателей на облаке блокируют 11-е устройство ДО записи ключа семьи", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "A");
    applyDevice(a);
    await a.secrets.set(SECRET_WEBDAV_CREDS, credsBase64("ivanov", "app-password"));
    const { familyId, familyKey } = await connectNewFamily({
      db: a.db,
      transport: disk.transport,
      secrets: a.secrets,
      identity: { deviceId: a.deviceId, memberId: a.memberId },
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    });
    // A синкается (пишет свой указатель) + 9 «призраков» на облаке = 10 ДРУГИХ.
    await runSync({
      db: a.db,
      transport: disk.transport,
      secrets: a.secrets,
      identity: { deviceId: a.deviceId, memberId: a.memberId },
      config: { familyId, webdavLogin: "ivanov", label: "Наша семья" },
    });
    for (let i = 0; i < 9; i++) {
      await putGhostPointer(disk, familyId, familyKey, `dev-ghost-${i}`);
    }
    // Устройство B подключается по коду — ДОЛЖНО получить отказ по данным облака.
    const b = await makeDevice(disk, "B");
    applyDevice(b);
    const code = buildConnectionCode({
      v: 1,
      familyId,
      familyKey,
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    });
    await expect(
      joinFamily(
        {
          db: b.db,
          transport: disk.transport,
          secrets: b.secrets,
          identity: { deviceId: b.deviceId, memberId: b.memberId },
          webdavLogin: "ivanov",
          webdavPassword: "app-password",
          label: "Наша семья",
        },
        code,
      ),
    ).rejects.toThrow(/лимит/);
    // Ключ семьи НЕ сохранён (проверка до записи секретов и первого push).
    expect(await b.secrets.get(SECRET_FAMILY_KEY)).toBeNull();
    // Конфиг синка не сохранён (sync не включён).
    const localB = await loadLocalSettings(b.db);
    expect(localB.sync?.enabled ?? false).toBe(false);
  });

  it(`лимит ${MAX_ACTIVE_DEVICES} — отозванное устройство из снапшота не считается: 9 указателей + 1 отозванный = проходит`, async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "A");
    applyDevice(a);
    await a.secrets.set(SECRET_WEBDAV_CREDS, credsBase64("ivanov", "app-password"));
    const { familyId, familyKey } = await connectNewFamily({
      db: a.db,
      transport: disk.transport,
      secrets: a.secrets,
      identity: { deviceId: a.deviceId, memberId: a.memberId },
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    });
    await runSync({
      db: a.db,
      transport: disk.transport,
      secrets: a.secrets,
      identity: { deviceId: a.deviceId, memberId: a.memberId },
      config: { familyId, webdavLogin: "ivanov", label: "Наша семья" },
    });
    // 8 активных «призраков» + 1 отозванный (в снапшоте isRevoked) = 9 активных ДРУГИХ.
    for (let i = 0; i < 8; i++) {
      await putGhostPointer(disk, familyId, familyKey, `dev-ghost-${i}`);
    }
    const revokedId = "dev-ghost-revoked";
    await putGhostPointer(disk, familyId, familyKey, revokedId);
    const snapRel = "snapshot-000000000001.json";
    const snapshot = {
      v: 1 as const,
      kind: "snapshot" as const,
      snapshotN: 1,
      createdAt: new Date().toISOString(),
      covered: {},
      entities: {
        devices: [
          {
            id: revokedId,
            updatedAt: new Date().toISOString(),
            deletedAt: null,
            deviceId: a.deviceId,
            authorId: a.memberId,
            memberId: a.memberId,
            label: "Старый телефон",
            platform: "android",
            isRevoked: true,
            lastSeenAt: new Date().toISOString(),
          },
        ],
      },
    };
    const envelope = await encryptForFamily(familyKey, JSON.stringify(snapshot), syncAad(familyId, snapRel));
    disk.files.set(`Kaznachei/${familyId}/${snapRel}`, utf8Bytes(JSON.stringify(envelope)));
    // B подключается: 9 активных < 10 — пропуск разрешён; после join данные семьи загружены.
    const b = await makeDevice(disk, "B");
    applyDevice(b);
    const code = buildConnectionCode({
      v: 1,
      familyId,
      familyKey,
      webdavLogin: "ivanov",
      webdavPassword: "app-password",
      label: "Наша семья",
    });
    await joinFamily(
      {
        db: b.db,
        transport: disk.transport,
        secrets: b.secrets,
        identity: { deviceId: b.deviceId, memberId: b.memberId },
        webdavLogin: "ivanov",
        webdavPassword: "app-password",
        label: "Наша семья",
      },
      code,
    );
    const localB = await loadLocalSettings(b.db);
    expect(localB.sync?.enabled).toBe(true);
    expect(localB.sync?.familyId).toBe(familyId);
  });
});

// ---------------------------------------------------------------------------
// v1.7.1 (P0 ревью v1.7.0): connectNewFamily для provider "gdrive" — ТОЧНЫЙ
// порядок вызовов: сохранение refresh-токена → probe → resolveRootFolder →
// сохранение rootFolderId → только ЗАТЕМ MKCOL (ensureDirs). Прежний порядок
// создавал batches/ и pointers/ прямо в корне Google Диска: клиент без
// привязки (rootFolderId == null) разыменовывал пути от корня Диска.
// ---------------------------------------------------------------------------

describe("v1.7.1 connectNewFamily (gdrive): порядок привязки папки", () => {
  it("save refreshToken → probe → resolveRootFolder → save rootFolderId → MKCOL уже с папкой семьи", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "A");
    applyDevice(a);

    // Лог ВСЕХ вызовов (транспорт + секреты + resolveRootFolder) в общем порядке.
    const calls: string[] = [];
    const baseTransport = disk.transport;
    const transport: SyncTransport = {
      async request(method, path, body) {
        calls.push(`${method} ${path}`);
        return baseTransport.request(method, path, body);
      },
    };
    const baseSecrets = a.secrets;
    const secrets: SecretStore = {
      async get(key) {
        return baseSecrets.get(key);
      },
      async set(key, value) {
        calls.push(`set ${key}`);
        return baseSecrets.set(key, value);
      },
      async delete(key) {
        calls.push(`delete ${key}`);
        return baseSecrets.delete(key);
      },
    };
    const resolveRootFolder = async (familyId: string): Promise<string> => {
      calls.push(`resolveRootFolder ${familyId}`);
      return "rootFolderId-fake-123";
    };

    const { familyId, connectionCode } = await connectNewFamily({
      db: a.db,
      transport,
      secrets,
      identity: { deviceId: a.deviceId, memberId: a.memberId },
      provider: "gdrive",
      gdriveRefreshToken: "1//test-refresh-token-abc123",
      resolveRootFolder,
      label: "Наша семья",
    });

    // Точный порядок (индексы должны возрастать именно в такой последовательности):
    // set(refreshToken) → PROPFIND (probe) → resolveRootFolder → set(rootFolderId) → MKCOL.
    const idxSetRefresh = calls.indexOf(`set ${SECRET_GDRIVE_REFRESH_TOKEN}`);
    const idxProbe = calls.findIndex((c) => c === "PROPFIND ");
    const idxResolve = calls.findIndex((c) => c.startsWith("resolveRootFolder "));
    const idxSetRoot = calls.indexOf(`set ${SECRET_GDRIVE_ROOT_FOLDER_ID}`);
    const idxFirstMkcol = calls.findIndex((c) => c.startsWith("MKCOL "));
    expect(idxSetRefresh).toBeGreaterThanOrEqual(0);
    expect(idxProbe).toBeGreaterThanOrEqual(0);
    // refresh-токен сохранён ДО probe: мост читает секрет при каждом запросе.
    expect(idxProbe).toBeGreaterThan(idxSetRefresh);
    // resolveRootFolder — после probe; rootFolderId — сразу после него.
    expect(idxResolve).toBeGreaterThan(idxProbe);
    expect(idxSetRoot).toBe(idxResolve + 1);
    // ensureDirs — только ПОСЛЕ сохранения rootFolderId (иначе batches/pointers
    // создаются в корне Диска клиентом без привязки).
    expect(idxFirstMkcol).toBeGreaterThan(idxSetRoot);

    // Никаких записей ВНЕ Kaznachei/…: подкаталоги создаются внутри папки семьи.
    const mkcolPaths = calls.filter((c) => c.startsWith("MKCOL ")).map((c) => c.slice("MKCOL ".length));
    for (const p of mkcolPaths) {
      expect(p === "Kaznachei" || p.startsWith(`Kaznachei/${familyId}`)).toBe(true);
    }
    expect(mkcolPaths).toContain(`Kaznachei/${familyId}/batches`);
    expect(mkcolPaths).toContain(`Kaznachei/${familyId}/pointers`);

    // Секреты действительно сохранены, код подключения несёт provider/rootFolderId/refreshToken.
    expect(await a.secrets.get(SECRET_GDRIVE_REFRESH_TOKEN)).toBe("1//test-refresh-token-abc123");
    expect(await a.secrets.get(SECRET_GDRIVE_ROOT_FOLDER_ID)).toBe("rootFolderId-fake-123");
    const payload = parseConnectionCode(connectionCode);
    expect(payload.provider).toBe("gdrive");
    expect(payload.rootFolderId).toBe("rootFolderId-fake-123");
    expect(payload.refreshToken).toBe("1//test-refresh-token-abc123");
  });

  it("probe падает — секреты Google подчищены, папка не создаётся", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "A");
    applyDevice(a);
    // Транспорт «Google недоступен» на probe.
    const transport: SyncTransport = {
      async request() {
        return { status: 0, error: "Сеть недоступна" };
      },
    };
    await expect(
      connectNewFamily({
        db: a.db,
        transport,
        secrets: a.secrets,
        identity: { deviceId: a.deviceId, memberId: a.memberId },
        provider: "gdrive",
        gdriveRefreshToken: "1//test-refresh-token-abc123",
        resolveRootFolder: async () => "rootFolderId-fake-123",
        label: "Наша семья",
      }),
    ).rejects.toThrow(/недоступна/i);
    // refresh-токен был сохранён ДО probe (мост) — проверка провалилась ДО
    // resolveRootFolder и ensureDirs: ни папки, ни rootFolderId в секретах.
    expect(await a.secrets.get(SECRET_GDRIVE_ROOT_FOLDER_ID)).toBeNull();
    expect(await a.secrets.get(SECRET_FAMILY_KEY)).toBeNull();
    const local = await loadLocalSettings(a.db);
    expect(local.sync?.enabled ?? false).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// v2.1.2 (P1 ревью v2.1.1) — регресс-тесты
// ---------------------------------------------------------------------------

/** Транзакция для прямой записи в БД/батчи/снапшоты (без repo-слоя). */
function rawTx(p: {
  id: string;
  updatedAt: string;
  deviceId: string;
  authorId?: string;
  amountMinor?: number;
  description?: string;
  accountId?: string;
  deletedAt?: string | null;
}): Transaction {
  return {
    id: p.id,
    type: "expense",
    amountMinor: p.amountMinor ?? 1000,
    currency: "RUB",
    baseCurrencyCode: "RUB",
    exchangeRateToBase: 1,
    accountId: p.accountId ?? "acc-raw",
    toAccountId: null,
    toAmountMinor: null,
    feeMinor: 0,
    categoryId: null,
    date: "2026-06-01",
    description: p.description ?? "",
    tagIds: [],
    recurringRuleId: null,
    debtId: null,
    debtAction: null,
    importBatchId: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    receiptId: null,
    updatedAt: p.updatedAt,
    deletedAt: p.deletedAt ?? null,
    deviceId: p.deviceId,
    authorId: p.authorId ?? "member-raw",
  };
}

describe("v2.1.2 (P1 ревью v2.1.1)", () => {
  it("P1-01: снапшот (E 12:00) не затирается нескомпактированным батчем (E 11:00)", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Устройство А");
    const familyId = "fam-p1-01";
    const familyKey = generateFamilyKey();
    await a.secrets.set(SECRET_FAMILY_KEY, familyKey);

    // Локально: E (10:00) — прямая запись мимо outbox (создано раньше).
    applyDevice(a);
    await putOne(a.db, STORE.transactions, rawTx({ id: "tx-e", updatedAt: "2026-06-01T10:00:00.000Z", deviceId: a.deviceId, amountMinor: 1000, description: "E 10:00" }));

    // Снапшот на «Диске» (после компактации устройства dev-other): E (12:00).
    const snapRel = snapshotPath(1);
    const snapshot = {
      v: 1,
      kind: "snapshot",
      snapshotN: 1,
      createdAt: "2026-06-01T12:05:00.000Z",
      covered: { "dev-other": 5 },
      entities: { transactions: [rawTx({ id: "tx-e", updatedAt: "2026-06-01T12:00:00.000Z", deviceId: "dev-other", amountMinor: 3000, description: "E 12:00" })] },
    };
    const snapEnvelope = await encryptForFamily(familyKey, JSON.stringify(snapshot), syncAad(familyId, snapRel));
    await disk.transport.request("PUT", `Kaznachei/${familyId}/${snapRel}`, utf8Bytes(JSON.stringify(snapEnvelope)));

    // Нескомпактированный батч dev-other: E (11:00) — СТАРЕЕ снапшота.
    const batchRel = batchPath("dev-other", 6);
    const batch = {
      v: 1,
      kind: "batch",
      batchId: "6",
      deviceId: "dev-other",
      createdAt: "2026-06-01T11:01:00.000Z",
      changes: [{ store: "transactions", entity: rawTx({ id: "tx-e", updatedAt: "2026-06-01T11:00:00.000Z", deviceId: "dev-other", amountMinor: 2000, description: "E 11:00" }) }],
    };
    const batchEnvelope = await encryptForFamily(familyKey, JSON.stringify(batch), syncAad(familyId, batchRel));
    await disk.transport.request("PUT", `Kaznachei/${familyId}/${batchRel}`, utf8Bytes(JSON.stringify(batchEnvelope)));

    // Один цикл: push (outbox пуст) → pull снапшота → pull батча.
    const res = await runSync(runDeps(a, disk, familyId));
    expect(res.status).toBe("ok");
    expect(res.pulled).toBeGreaterThanOrEqual(1);

    // В БД осталась свежая запись ИЗ СНАПШОТА (12:00). Раньше localMap после
    // снапшота не обновлялся, и батч (11:00) «выигрывал» у устаревшей
    // локальной копии (10:00) — в БД оказывалась запись 11:00.
    applyDevice(a);
    const tx = (await getAll<Transaction>(a.db, STORE.transactions)).find((t) => t.id === "tx-e");
    expect(tx).toBeDefined();
    expect(tx!.amountMinor).toBe(3000);
    expect(tx!.updatedAt).toBe("2026-06-01T12:00:00.000Z");
  }, 30000);

  it("P1-02: ошибка первого runSync при joinFamily — ошибка наружу, семейные family_settings не перезаписываются", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Первый");
    const familyId = await setupFamily(disk, [a]);
    await sync(a, disk, familyId); // данные семьи (в т.ч. family_settings RUB) на облаке

    // Устройство B: уникальные локальные family_settings (USD) до подключения.
    const b = await makeDevice(disk, "Второй");
    const fsB = await getOne<FamilySettings>(b.db, STORE.familySettings, "family_settings");
    await putOne(b.db, STORE.familySettings, { ...fsB, baseCurrency: "USD", updatedAt: "2026-06-01T00:00:00.000Z" });

    // Транспорт ломает ТОЛЬКО PROPFIND каталога семьи (первый runSync падает
    // на pull), пропуская probeTransport/ensureDirs/подсчёт устройств.
    const dir = `Kaznachei/${familyId}`;
    const flaky: SyncTransport = {
      request: async (method, path, body) => {
        if (method === "PROPFIND" && (path === `${dir}/` || path === `${dir}`)) {
          return { status: 500, dateMs: Date.now() };
        }
        return disk.transport.request(method, path, body);
      },
    };

    const familyKey = await a.secrets.get("sync:family_key");
    const code = buildConnectionCode({ v: 1, familyId, familyKey: familyKey!, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" });
    await expect(
      joinFamily(
        { db: b.db, transport: flaky, secrets: b.secrets, identity: { deviceId: b.deviceId, memberId: b.memberId }, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" },
        code,
      ),
    ).rejects.toThrow(/Первичная загрузка семьи не удалась/);

    // Ничего не поставлено в outbox — локальные данные Б не уедут в семью.
    expect(await outboxEntries(b.db)).toHaveLength(0);
    // Локальные family_settings Б не перезаписаны.
    const fsAfter = await getOne<FamilySettings>(b.db, STORE.familySettings, "family_settings");
    expect(fsAfter?.baseCurrency).toBe("USD");
    // Семейные данные на облаке не тронуты: А видит свою базовую валюту.
    applyDevice(a);
    await sync(a, disk, familyId);
    const fsA = await getOne<FamilySettings>(a.db, STORE.familySettings, "family_settings");
    expect(fsA?.baseCurrency).toBe("RUB");
  }, 30000);

  it("P1-02b: успешный joinFamily — скачанные сущности не перевыгружаются, уникальные локальные догружаются", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Первый");
    applyDevice(a);
    const catA = await saveCategory({ name: "Семейная категория", type: "expense", icon: "F", color: "#1976D2" });
    const accA = await saveAccount({ name: "Семейный счёт", type: "cash", currency: "RUB" });
    const txA = await saveTransaction({ type: "expense", amountMinor: 5000, currency: "RUB", accountId: accA.id, categoryId: catA.id, date: "2026-06-01", description: "семейная операция" });
    const familyId = await setupFamily(disk, [a]);
    await sync(a, disk, familyId); // данные семьи на облаке

    // Устройство B до подключения: уникальные локальные счёт/категория/операция.
    const b = await makeDevice(disk, "Второй");
    applyDevice(b);
    const catB = await saveCategory({ name: "Локальная категория Б", type: "expense", icon: "B", color: "#F9A825" });
    const accB = await saveAccount({ name: "Уникальный счёт Б", type: "cash", currency: "RUB" });
    const txB = await saveTransaction({ type: "expense", amountMinor: 777, currency: "RUB", accountId: accB.id, categoryId: catB.id, date: "2026-06-02", description: "локальная операция Б" });
    // Запоминаем, что существовало ДО pull (для проверки «не перевыгружаются»).
    const prePullIds = new Set<string>([accB.id, catB.id, txB.id]);

    const familyKey = await a.secrets.get("sync:family_key");
    const code = buildConnectionCode({ v: 1, familyId, familyKey: familyKey!, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" });
    await joinFamily(
      { db: b.db, transport: disk.transport, secrets: b.secrets, identity: { deviceId: b.deviceId, memberId: b.memberId }, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" },
      code,
    );

    // B получил семейные данные (первый pull).
    const bAccs = await getAll<Account>(b.db, STORE.accounts);
    expect(bAccs.some((x) => x.id === accA.id)).toBe(true);

    // Первичный батч Б на «Диске»: только записи, существовавшие локально
    // до pull. Скачанные из облака (accA/txA/catA) повторно НЕ выгружаются —
    // раньше enqueueAllForSync ставил в outbox ВСЮ семью.
    const prefix = `Kaznachei/${familyId}/batches/${encodeURIComponent(b.deviceId)}/`;
    const pushedIds = new Set<string>();
    for (const key of disk.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rel = key.slice(`Kaznachei/${familyId}/`.length);
      const file = disk.files.get(key)!;
      const text = await decryptFromFamily(familyKey!, JSON.parse(new TextDecoder().decode(file)), syncAad(familyId, rel));
      for (const c of parseBatchFile(rel, text).changes) pushedIds.add(c.entity.id);
    }
    expect(pushedIds.size).toBeGreaterThan(0);
    for (const id of prePullIds) expect(pushedIds.has(id)).toBe(true);
    expect(pushedIds.has(accA.id)).toBe(false);
    expect(pushedIds.has(txA.id)).toBe(false);
    expect(pushedIds.has(catA.id)).toBe(false);

    // Уникальные данные Б догрузились в семью.
    applyDevice(a);
    await sync(a, disk, familyId);
    const aAccs = await getAll<Account>(a.db, STORE.accounts);
    expect(aAccs.some((x) => x.id === accB.id)).toBe(true);
  }, 30000);
});

// ---------------------------------------------------------------------------
// v2.1.2 (P2 ревью v2.1.1): TOCTOU при pull, ensureDirs 409, битые пути
// ---------------------------------------------------------------------------

describe("v2.1.2 (P2 ревью): защита фазы записи pull", () => {
  it("P2-04: TOCTOU — локальная правка (12:00) во время pull не затирается старым батчем (11:00)", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Первый");
    applyDevice(a);
    const cat = await saveCategory({ name: "Категория", type: "expense", icon: "C", color: "#1976D2" });
    const acc = await saveAccount({ name: "Счёт", type: "cash", currency: "RUB" });
    const tx1 = await saveTransaction({ type: "expense", amountMinor: 1000, currency: "RUB", accountId: acc.id, categoryId: cat.id, date: "2026-06-01", description: "v1 (10:00)" });
    const familyId = await setupFamily(disk, [a]);
    await sync(a, disk, familyId); // v1 ушла в облако и есть на A

    // B подключается, правит операцию (v2, 11:00) и выгружает батч.
    const b = await makeDevice(disk, "Второй");
    applyDevice(b);
    const familyKey = await a.secrets.get("sync:family_key");
    const code = buildConnectionCode({ v: 1, familyId, familyKey: familyKey!, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" });
    await joinFamily(
      { db: b.db, transport: disk.transport, secrets: b.secrets, identity: { deviceId: b.deviceId, memberId: b.memberId }, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" },
      code,
    );
    await sleep2();
    await saveTransaction({ type: "expense", amountMinor: 2000, currency: "RUB", accountId: acc.id, categoryId: cat.id, date: "2026-06-01", description: "v2 (11:00)" }, tx1.id);
    await sync(b, disk, familyId); // батч B с v2 (11:00) на «Диске»

    // A держит v1 (10:00). Фаза чтения (2a) видит v1; на GET чужого батча
    // «пользователь» успевает править операцию локально (v3, 12:00) —
    // правка НОВЕЕ батча. Фаза записи обязана перечитать и проиграть LWW.
    let injected = false;
    const raceTransport: SyncTransport = {
      async request(method: string, path: string, body?: Uint8Array): Promise<TransportResponse> {
        const res = await disk.transport.request(method, path, body);
        if (!injected && method === "GET" && path.includes(`batches/${encodeURIComponent(b.deviceId)}`)) {
          injected = true;
          applyDevice(a);
          await saveTransaction({ type: "expense", amountMinor: 3000, currency: "RUB", accountId: acc.id, categoryId: cat.id, date: "2026-06-01", description: "v3 (12:00) локальная правка" }, tx1.id);
        }
        return res;
      },
    };
    const res = await runSync(runDeps(a, disk, familyId, { transport: raceTransport }));
    expect(res.status).toBe("ok");
    expect(injected).toBe(true);

    // Раньше os.put(entity) записывал v2 поверх v3 — правка 12:00 терялась.
    const txA = await getOne<Transaction>(a.db, STORE.transactions, tx1.id);
    expect(txA?.description).toBe("v3 (12:00) локальная правка");
    expect(txA?.amountMinor).toBe(3000);
  }, 30000);

  it("P2-04: обычный pull (без гонки) по-прежнему применяет чужой батч (контроль)", async () => {
    const disk = createFakeDisk();
    const a = await makeDevice(disk, "Первый");
    applyDevice(a);
    const acc = await saveAccount({ name: "Счёт А", type: "cash", currency: "RUB" });
    const familyId = await setupFamily(disk, [a]);
    await sync(a, disk, familyId);

    const b = await makeDevice(disk, "Второй");
    applyDevice(b);
    const familyKey = await a.secrets.get("sync:family_key");
    const code = buildConnectionCode({ v: 1, familyId, familyKey: familyKey!, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" });
    await joinFamily(
      { db: b.db, transport: disk.transport, secrets: b.secrets, identity: { deviceId: b.deviceId, memberId: b.memberId }, webdavLogin: "ivanov", webdavPassword: "app-password", label: "Наша семья" },
      code,
    );
    await sleep2();
    const accB = await saveAccount({ name: "Счёт Б", type: "cash", currency: "RUB" });
    await sync(b, disk, familyId);

    await sync(a, disk, familyId);
    const aAccs = await getAll<Account>(a.db, STORE.accounts);
    expect(aAccs.some((x) => x.id === accB.id)).toBe(true);
  }, 30000);
});

describe("v2.1.2 (P2 ревью): ensureDirs и битые пути указателей", () => {
  it("P2-09: ensureDirs — 409 ЧЕСТНО повторяется после первого прохода (родители созданы)", async () => {
    const mkcolCalls: string[] = [];
    const transport: SyncTransport = {
      async request(method: string, path: string): Promise<TransportResponse> {
        if (method !== "MKCOL") throw new Error(`неожиданный метод ${method}`);
        mkcolCalls.push(path);
        // «Гонка» MKCOL: batches/ отвечает 409 на первую попытку.
        if (path === "Kaznachei/fam-x/batches" && mkcolCalls.filter((p) => p === path).length === 1) {
          return { status: 409 };
        }
        return { status: 201 };
      },
    };
    await expect(ensureDirs(transport, "fam-x")).resolves.toBeUndefined();
    expect(mkcolCalls.filter((p) => p === "Kaznachei/fam-x/batches").length).toBe(2);
  });

  it("P2-09: ensureDirs — повторный 409 наружу как понятная ошибка (не молчаливый успех)", async () => {
    const transport: SyncTransport = {
      async request(method: string, path: string): Promise<TransportResponse> {
        if (method !== "MKCOL") throw new Error(`неожиданный метод ${method}`);
        return path === "Kaznachei/fam-y/pointers" ? { status: 409 } : { status: 201 };
      },
    };
    await expect(ensureDirs(transport, "fam-y")).rejects.toThrow(/pointers/);
  });

  it("P2-09: countCloudActiveDevices — битый %E0%A4 в пути указателя не роняет подсчёт", async () => {
    const dir = "Kaznachei/fam-z";
    const xml = (children: string[]): string =>
      `<d:multistatus xmlns:d="DAV:">${children
        .map((c) => `<d:response><d:href>/${c}</d:href></d:response>`)
        .join("")}</d:multistatus>`;
    const transport: SyncTransport = {
      async request(method: string, path: string): Promise<TransportResponse> {
        if (method === "PROPFIND" && path === `${dir}/pointers/`) {
          return {
            status: 207,
            body: utf8Bytes(xml([`${dir}/pointers/dev%20ok.json`, `${dir}/pointers/bad%E0%A4dev.json`, `${dir}/pointers/dev-own.json`])),
          };
        }
        throw new Error(`неожиданный запрос ${method} ${path}`);
      },
    };
    // dev-own — своё (исключается); dev%20ok — чужое валидное; bad%E0%A4dev —
    // битая percent-последовательность, раньше URIError ронял весь подсчёт.
    const n = await countCloudActiveDevices(transport, "k".repeat(43), "fam-z", "dev-own");
    expect(n).toBe(1);
  });
});
