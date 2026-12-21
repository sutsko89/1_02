/**
 * JSON v2 бэкап/восстановление (T1.7.2/T1.7.3).
 *
 * Формат: { schemaVersion: 2, exportedAt, appVersion, sha256, data: {...} }
 *  - data включает ВСЕ синхронизируемые таблицы (Member, Device, FamilySettings,
 *    Account, Category, Tag, Transaction, RecurringRule, Budget, Goal, Debt,
 *    DebtPayment, ручные ExchangeRate) + локальные templates/import_batches;
 *  - sha256 = SHA-256 канонического JSON блока data (стабильный порядок ключей);
 *  - восстановление: валидация zod, проверка sha256, ОБЯЗАТЕЛЬНЫЙ автобэкап
 *    текущего состояния, режимы «Заменить всё» и «Объединить (LWW merge)».
 */
import { z } from "zod";
import { STORE, StoreName, clearStore, getAll, putMany } from "@/db/db";
import { FamilySettings } from "@/db/schema";
import { APP_VERSION } from "./updates";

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

const hex64 = /^[0-9a-fA-F]{64}$/;

const entitySchema = z.object({
  id: z.string().min(1),
  updatedAt: z.string().min(1),
}).passthrough();

const transactionEntitySchema = entitySchema.extend({
  type: z.enum(["income", "expense", "transfer"]),
  amountMinor: z.number().int(),
  accountId: z.string().min(1),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
}).passthrough();

const budgetEntitySchema = entitySchema.extend({
  categoryId: z.string().min(1),
  amountMinor: z.number().int().positive(),
  monthKey: z.string().regex(/^\d{4}-\d{2}$/),
}).passthrough();

const familySettingsSchema = entitySchema.extend({
  baseCurrency: z.string().min(3),
  budgetPeriodStartDay: z.number().int().min(1).max(28),
}).passthrough();

const storeArraySchema = z.array(z.unknown());

const backupSchema = z.object({
  schemaVersion: z.literal(2),
  exportedAt: z.string().min(1),
  appVersion: z.string().min(1),
  sha256: z.string().regex(hex64),
  data: z.object({
    members: storeArraySchema.optional(),
    devices: storeArraySchema.optional(),
    family_settings: z.array(familySettingsSchema).max(1).optional(),
    accounts: storeArraySchema.optional(),
    categories: storeArraySchema.optional(),
    tags: storeArraySchema.optional(),
    transactions: z.array(transactionEntitySchema).optional(),
    recurring_rules: storeArraySchema.optional(),
    budgets: z.array(budgetEntitySchema).optional(),
    goals: storeArraySchema.optional(),
    debts: storeArraySchema.optional(),
    debt_payments: storeArraySchema.optional(),
    exchange_rates: storeArraySchema.optional(),
    templates: storeArraySchema.optional(),
    import_batches: storeArraySchema.optional(),
  }).passthrough(),
});

export interface ParsedBackup {
  payload: BackupPayload;
  /** recomputedSha256 === payload.sha256 (проверка целостности). */
  integrityOk: boolean;
  recomputedSha256: string;
}

/** Разбор и валидация файла бэкапа. Бросает Error с понятным текстом. */
export async function parseBackup(text: string): Promise<ParsedBackup> {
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

/** LWW-сравнение (Этап 2 semantics заранее): updatedAt, при равенстве — deviceId. */
function remoteWins(remote: Record<string, unknown>, local: Record<string, unknown> | undefined): boolean {
  if (!local) return true;
  const ru = String(remote.updatedAt ?? "");
  const lu = String(local.updatedAt ?? "");
  if (ru !== lu) return ru > lu;
  return String(remote.deviceId ?? "") > String(local.deviceId ?? "");
}

/**
 * Восстановление бэкапа. Автобэкап текущего состояния делается ДО изменений
 * и возвращается вызывающему (UI предлагает сохранить/скачать). Текущее
 * LocalDeviceSettings не перезаписывается: deviceId устройства и настройки
 * темы/локали сохраняются (identity устройства важнее бэкапа).
 */
export async function restoreBackup(
  db: IDBDatabase,
  payload: BackupPayload,
  mode: RestoreMode,
): Promise<RestoreResult> {
  const autoBackupJson = await buildBackupJson(db);
  const data = payload.data;
  const allStores: StoreName[] = [
    ...SYNC_STORE_KEYS,
    STORE.exchangeRates,
    ...LOCAL_STORE_KEYS,
  ];

  if (mode === "replace") {
    // Заменить всё: очистка + запись (кроме local_device_settings и локального
    // deviceId-контекста; sync_outbox чистится — данные заменены целиком).
    for (const store of [...allStores, STORE.syncOutbox]) {
      if (store === STORE.localSettings) continue;
      await clearStore(db, store);
    }
    let written = 0;
    for (const store of allStores) {
      if (store === STORE.localSettings) continue;
      const items = (data[store] ?? []) as Record<string, unknown>[];
      if (items.length === 0) continue;
      await putMany(db, store, items);
      written += items.length;
    }
    // family_settings singleton: если в бэкапе отсутствует — пишем дефолт,
    // чтобы loadFamilySettings не падал.
    const fsItems = (data[STORE.familySettings] ?? []) as FamilySettings[];
    if (fsItems.length === 0) {
      const fallback: FamilySettings = {
        id: "family_settings",
        baseCurrency: "RUB",
        budgetPeriodStartDay: 1,
        defaultScopeFilter: "shared_and_mine",
        updatedAt: new Date().toISOString(),
        deletedAt: null,
        deviceId: "",
        authorId: "",
      };
      await putMany(db, STORE.familySettings, [fallback]);
      written += 1;
    }
    return { mode, autoBackupJson, written };
  }

  // Объединить (LWW merge): по id, побеждает свежий updatedAt (ничья — больший deviceId).
  let written = 0;
  for (const store of allStores) {
    if (store === STORE.localSettings) continue;
    const remoteItems = (data[store] ?? []) as Record<string, unknown>[];
    if (remoteItems.length === 0) continue;
    const localItems = await getAll<Record<string, unknown>>(db, store);
    const localById = new Map(localItems.map((item) => [String(item.id), item]));
    const winners: Record<string, unknown>[] = [];
    for (const remote of remoteItems) {
      const id = String(remote.id);
      const local = localById.get(id);
      if (remoteWins(remote, local)) {
        winners.push(remote);
      }
    }
    if (winners.length > 0) {
      await putMany(db, store, winners);
      written += winners.length;
    }
  }
  return { mode, autoBackupJson, written };
}
