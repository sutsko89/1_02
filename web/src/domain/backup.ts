/**
 * JSON v2 бэкап/восстановление (T1.7.2/T1.7.3).
 *
 * Формат: { schemaVersion: 2, exportedAt, appVersion, sha256, data: {...} }
 *  - data включает ВСЕ синхронизируемые таблицы (Member, Device, FamilySettings,
 *    Account, Category, Tag, Transaction, RecurringRule, Budget, Goal, Debt,
 *    DebtPayment, ручные ExchangeRate) + локальные templates/import_batches;
 *  - sha256 = SHA-256 канонического JSON блока data (стабильный порядок ключей);
 *  - восстановление: валидация zod, проверка sha256, ОБЯЗАТЕЛЬНЫЙ автобэкап
 *    текущего состояния (сохраняется в Downloads ДО начала записи), режимы
 *    «Заменить всё» и «Объединить (LWW merge)».
 *
 * v1.5.1 (ревизия):
 *  - строгие zod-схемы для КАЖДОЙ таблицы вместо z.array(z.unknown()) — битые
 *    записи с валидным sha256 больше не проходят восстановление;
 *  - Transaction.amountMinor строго > 0 (схема v2: суммы положительные);
 *  - режим replace выполняется ОДНОЙ readwrite-транзакцией (очистка + запись):
 *    сбой посреди восстановления не оставляет БД наполовину очищенной;
 *  - автобэкап можно передать уже собранным (UI сохраняет файл до записи).
 */
import { z } from "zod";
import { STORE, StoreName, getAll, notifyDataChanged, putManyWithOutbox } from "@/db/db";
import { FamilySettings } from "@/db/schema";
import { APP_VERSION } from "./updates";
// v2.1.0 (A7): LWW-правило переиспользуется из sync/merge — tombstone-aware
// (эффективное время tombstone = max(updatedAt, deletedAt), старая запись
// не воскрешает tombstone).
import { remoteWins as mergeRemoteWins } from "./sync/merge";

/** Синхронизируемые store в порядке записи (exchange_rates — только manual). */
const SYNC_STORE_KEYS = [
  STORE.members,
  STORE.devices,
  STORE.familySettings,
  STORE.accounts,
  STORE.categories,
  STORE.tags,
  STORE.transactions,
  STORE.recurringRules,
  STORE.budgets,
  STORE.goals,
  STORE.debts,
  STORE.debtPayments,
] as const;

const LOCAL_STORE_KEYS = [STORE.templates, STORE.importBatches] as const;

// ----------------------------- Канонический JSON -----------------------------

/** Стабильная сериализация: ключи отсортированы на любом уровне вложенности. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export interface BackupData {
  [key: string]: unknown[];
}

export interface BackupPayload {
  schemaVersion: 2;
  exportedAt: string;
  appVersion: string;
  sha256: string;
  data: BackupData;
}

// ----------------------------- Сборка -----------------------------

/** Собирает data-блок бэкапа из открытой БД (exchange_rates — только manual). */
export async function collectBackupData(db: IDBDatabase): Promise<BackupData> {
  const data: BackupData = {};
  for (const store of SYNC_STORE_KEYS) {
    const items = await getAll<Record<string, unknown>>(db, store);
    data[store] = items;
  }
  const rates = await getAll<Record<string, unknown>>(db, STORE.exchangeRates);
  data[STORE.exchangeRates] = rates.filter((r) => r.source === "manual"); // auto — локальный кэш, НЕ синкается
  for (const store of LOCAL_STORE_KEYS) {
    data[store] = await getAll<Record<string, unknown>>(db, store);
  }
  return data;
}

/** Полный бэкап-JSON v2 (со sha256 блока data). */
export async function buildBackupJson(db: IDBDatabase, appVersion = APP_VERSION): Promise<string> {
  const data = await collectBackupData(db);
  const sha256 = await sha256Hex(canonicalJson(data));
  const payload: BackupPayload = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    appVersion,
    sha256,
    data,
  };
  return JSON.stringify(payload, null, 2);
}

// ----------------------------- Валидация (zod) -----------------------------
// v1.5.1: у каждой таблицы — своя схема по обязательным полям схемы v2.
// Прочие поля — passthrough: бэкапы будущих версий не отклоняются.

const hex64 = /^[0-9a-fA-F]{64}$/;
const dateIso = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const currency = z.string().min(3);
const intAmount = z.number().int();

const entitySchema = z.object({
  id: z.string().min(1),
  updatedAt: z.string().min(1),
}).passthrough();

const memberEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  color: z.string().min(1),
  avatarInitial: z.string().min(1),
}).passthrough();

const deviceEntitySchema = entitySchema.extend({
  memberId: z.string().min(1),
  platform: z.enum(["android", "web"]),
}).passthrough();

const accountEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  type: z.enum(["cash", "debit", "credit", "savings", "debt"]),
  currency,
  initialBalanceMinor: intAmount,
}).passthrough();

const categoryEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  type: z.enum(["income", "expense"]),
}).passthrough();

const tagEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  color: z.string().min(1),
}).passthrough();

const transactionEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(), // v1.5.1: было без .positive()
  currency,
  baseCurrencyCode: currency,
  accountId: z.string().min(1), // ТЗ: accountId обязателен всегда
  date: dateIso,
}).passthrough();

const recurringRuleEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(),
  currency,
  accountId: z.string().min(1),
  frequency: z.enum(["daily", "weekly", "monthly", "yearly"]),
  interval: intAmount.min(1),
  startDate: dateIso,
}).passthrough();

const budgetEntitySchema = entitySchema.extend({
  categoryId: z.string().min(1),
  amountMinor: intAmount.positive(),
  currency,
  periodStartDay: intAmount.min(1).max(28),
  monthKey: z.string().regex(/^\d{4}-\d{2}$/),
  rolloverEnabled: z.boolean(),
  isLocked: z.boolean(),
}).passthrough();

const goalEntitySchema = entitySchema.extend({
  name: z.string().min(1),
  targetMinor: intAmount,
  currency,
}).passthrough();

const debtEntitySchema = entitySchema.extend({
  direction: z.enum(["i_owe", "owed_to_me"]),
  counterparty: z.string().min(1),
  principalMinor: intAmount,
  currency,
}).passthrough();

const debtPaymentEntitySchema = entitySchema.extend({
  debtId: z.string().min(1),
  kind: z.enum(["repayment", "increase"]),
  amountMinor: intAmount,
  date: dateIso,
}).passthrough();

const exchangeRateEntitySchema = entitySchema.extend({
  fromCurrency: currency,
  toCurrency: currency,
  rate: z.number().positive(),
  source: z.enum(["auto", "manual"]),
}).passthrough();

const templateEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: intAmount.positive(),
  currency,
  // accountId может быть пустым у шаблонов, импортированных из v1.4.x
  // («Без счёта» существовало в v1.4.0) — строгость только для v2-таблиц.
  accountId: z.string(),
}).passthrough();

const importBatchEntitySchema = entitySchema.extend({
  importedAt: z.string().min(1),
  filename: z.string().min(1),
}).passthrough();

const familySettingsSchema = entitySchema.extend({
  baseCurrency: currency,
  budgetPeriodStartDay: intAmount.min(1).max(28),
}).passthrough();

const backupSchema = z.object({
  schemaVersion: z.literal(2),
  exportedAt: z.string().min(1),
  appVersion: z.string().min(1),
  sha256: z.string().regex(hex64),
  data: z.object({
    members: z.array(memberEntitySchema).optional(),
    devices: z.array(deviceEntitySchema).optional(),
    family_settings: z.array(familySettingsSchema).max(1).optional(),
    accounts: z.array(accountEntitySchema).optional(),
    categories: z.array(categoryEntitySchema).optional(),
    tags: z.array(tagEntitySchema).optional(),
    transactions: z.array(transactionEntitySchema).optional(),
    recurring_rules: z.array(recurringRuleEntitySchema).optional(),
    budgets: z.array(budgetEntitySchema).optional(),
    goals: z.array(goalEntitySchema).optional(),
    debts: z.array(debtEntitySchema).optional(),
    debt_payments: z.array(debtPaymentEntitySchema).optional(),
    exchange_rates: z.array(exchangeRateEntitySchema).optional(),
    templates: z.array(templateEntitySchema).optional(),
    import_batches: z.array(importBatchEntitySchema).optional(),
  }).passthrough(),
});

export interface ParsedBackup {
  payload: BackupPayload;
  /** recomputedSha256 === payload.sha256 (проверка целостности). */
  integrityOk: boolean;
  recomputedSha256: string;
}

/** v2.1.0 (A7): максимум распарсиваемого JSON — 50 МБ (защита от OOM-краха
 * вкладки при восстановлении случайно выбранного файла-гиганта). */
export const MAX_BACKUP_JSON_BYTES = 50 * 1024 * 1024;

/** Разбор и валидация файла бэкапа. Бросает Error с понятным текстом. */
export async function parseBackup(text: string): Promise<ParsedBackup> {
  const byteLength = new TextEncoder().encode(text).length;
  if (byteLength > MAX_BACKUP_JSON_BYTES) {
    throw new Error(`Файл слишком большой (${Math.round(byteLength / (1024 * 1024))} МБ) — максимум ${Math.round(MAX_BACKUP_JSON_BYTES / (1024 * 1024))} МБ`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("Файл не является корректным JSON");
  }
  const parsed = backupSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(
      `Бэкап не прошёл валидацию: ${first ? `${first.path.join(".") || "корень"} — ${first.message}` : "неверная структура"}`,
    );
  }
  const payload = parsed.data as unknown as BackupPayload;
  const recomputed = await sha256Hex(canonicalJson(payload.data));
  const integrityOk = recomputed === payload.sha256.toLowerCase();
  return { payload, integrityOk, recomputedSha256: recomputed };
}

// ----------------------------- Восстановление -----------------------------

export type RestoreMode = "replace" | "merge";

export interface RestoreResult {
  mode: RestoreMode;
  /** Автобэкап текущего состояния (JSON, сделан ДО любых изменений). */
  autoBackupJson: string;
  written: number;
}

/**
 * LWW-правило для «Объединить» — переиспользовано из sync/merge.ts (v2.1.0, A7):
 * tombstone-aware (эффективное время tombstone = max(updatedAt, deletedAt)),
 * та же семантика, что и в синке. Локальная копия удалена.
 */

/**
 * Восстановление бэкапа. Автобэкап текущего состояния делается ДО изменений
 * (v1.5.1: его можно передать уже собранным — prebuiltAutoBackup, чтобы UI
 * сохранил файл в Downloads до начала записи) и возвращается вызывающему.
 * Текущее LocalDeviceSettings не перезаписывается: deviceId устройства и
 * настройки темы/локали сохраняются (identity устройства важнее бэкапа).
 *
 * v1.6.0: identity (deviceId/authorId текущего устройства) подставляется в
 * fallback family_settings, когда в бэкапе «Заменить всё» нет family_settings:
 * пустые строки ломали SyncableEntity-метаданные (не валидны как FK Member.id /
 * Device.id при синке Этапа 2). identity передаёт UI из RepoContext.
 */
export async function restoreBackup(
  db: IDBDatabase,
  payload: BackupPayload,
  mode: RestoreMode,
  prebuiltAutoBackup?: string,
  identity?: { deviceId: string; authorId: string },
): Promise<RestoreResult> {
  const autoBackupJson = prebuiltAutoBackup ?? (await buildBackupJson(db));
  const data = payload.data;
  const allStores: StoreName[] = [
    ...SYNC_STORE_KEYS,
    STORE.exchangeRates,
    ...LOCAL_STORE_KEYS,
  ];

  if (mode === "replace") {
    // Заменить всё (v1.5.1: ОДНА readwrite-транзакция на очистку и запись —
    // сбой посреди восстановления больше не оставляет БД наполовину
    // очищенной; раньше каждый store чистился/писался своей транзакцией).
    // local_device_settings не трогается; sync_outbox чистится — данные
    // заменены целиком.
    const storesInTx: StoreName[] = [...allStores, STORE.syncOutbox];
    const fsItems = (data[STORE.familySettings] ?? []) as FamilySettings[];
    let written = 0;
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storesInTx, "readwrite");
      const os = (store: StoreName) => tx.objectStore(store);
      for (const store of storesInTx) os(store).clear();
      for (const store of allStores) {
        const items = (data[store] ?? []) as Record<string, unknown>[];
        for (const item of items) os(store).put(item);
        written += items.length;
      }
      // family_settings singleton: если в бэкапе отсутствует — пишем дефолт,
      // чтобы loadFamilySettings не падал.
      if (fsItems.length === 0) {
        os(STORE.familySettings).put({
          id: "family_settings",
          baseCurrency: "RUB",
          budgetPeriodStartDay: 1,
          defaultScopeFilter: "shared_and_mine",
          updatedAt: new Date().toISOString(),
          deletedAt: null,
          // v1.6.0: из текущего контекста устройства вместо пустых строк
          // (пустые deviceId/authorId не валидны при синке Этапа 2).
          deviceId: identity?.deviceId ?? "",
          authorId: identity?.authorId ?? "",
        } satisfies FamilySettings);
        written += 1;
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    // v2.1.0 (A7): replace пишет store напрямую мимо putMany/putWithOutbox —
    // без события вкладки и кэш снимка транзакций оставались на старых данных.
    notifyDataChanged();
    return { mode, autoBackupJson, written };
  }

  // Объединить (LWW merge): по id, побеждает свежий updatedAt (ничья — больший deviceId);
  // v2.1.0 (A7): tombstone-aware правило из sync/merge.ts + запись через sync_outbox,
  // иначе объединённые из бэкапа записи не уезжали на другие устройства при синке.
  let written = 0;
  for (const store of allStores) {
    const remoteItems = (data[store] ?? []) as Record<string, unknown>[];
    if (remoteItems.length === 0) continue;
    const localItems = await getAll<Record<string, unknown>>(db, store);
    const localById = new Map(localItems.map((item) => [String(item.id), item]));
    const winners: Record<string, unknown>[] = [];
    for (const remote of remoteItems) {
      const id = String(remote.id);
      const local = localById.get(id);
      // Локальной записи нет — remote побеждает (как и раньше).
      if (!local || mergeRemoteWins(local as never, remote as never)) {
        winners.push(remote);
      }
    }
    if (winners.length > 0) {
      await putManyWithOutbox(db, store, winners, (item) => String((item as { updatedAt?: string }).updatedAt ?? new Date().toISOString()));
      written += winners.length;
    }
  }
  return { mode, autoBackupJson, written };
}
