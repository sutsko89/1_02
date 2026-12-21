/**
 * Формат файлов синхронизации на Яндекс.Диске (T2.1) — immutable-батчи:
 *  - batches/<deviceId>/<seq:12>.json — НЕИЗМЕНЯЕМЫЙ батч изменений устройства
 *    (перезапись запрещена протоколом: файл пишется один раз);
 *  - pointers/<deviceId>.json — указатель устройства: что оно уже применило
 *    (acked) и когда последний раз было живо (lastSeenAt);
 *  - snapshot-<n:12>.json — компактация (T2.1): слитый итог старых батчей,
 *    которые подтвердили (acked) ВСЕ активные устройства (кворум; отозванные
 *    isRevoked-устройства из кворума исключены).
 *
 * Все файлы шифруются AES-256-GCM (crypto.ts), AAD = familyId|fileName.
 * Схемы zod отклоняют битые файлы до записи в БД.
 */
import { z } from "zod";
import { STORE } from "@/db/db";
import { SyncableEntity } from "@/db/schema";

/**
 * Синхронизируемые store (как SYNC_STORE_KEYS в backup.ts + exchange_rates).
 * НЕ синхронизируются: templates, import_batches (локальные), local_device_settings,
 * sync_outbox, _migration_backup_v1.
 */
export const SYNCED_STORES = [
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
  STORE.exchangeRates,
] as const;

export type SyncedStore = (typeof SYNCED_STORES)[number];

const syncMeta = z.object({
  id: z.string().min(1),
  updatedAt: z.string().min(1),
  deletedAt: z.string().nullable(),
  deviceId: z.string().min(1),
  authorId: z.string().min(1),
});

/** Запись изменения: полный снимок сущности (passthrough — поля будущих версий проходят). */
const changeEntity = syncMeta.passthrough();

export const syncBatchSchema = z.object({
  v: z.literal(1),
  kind: z.literal("batch"),
  batchId: z.string().min(1),
  deviceId: z.string().min(1),
  createdAt: z.string().min(1),
  /** { store: [сущности] } — полный снимок сущности на момент записи батча. */
  changes: z.array(z.object({ store: z.string().min(1), entity: changeEntity })).min(1).max(500),
});

export const pointerSchema = z.object({
  v: z.literal(1),
  kind: z.literal("pointer"),
  deviceId: z.string().min(1),
  lastSeenAt: z.string().min(1),
  /** deviceId источника → максимальный применённый seq его батчей. */
  acked: z.record(z.string(), z.number().int().min(0)),
  /** Последний применённый номер snapshot (0 — снапшоты не применялись). */
  snapshotN: z.number().int().min(0),
});

export const snapshotSchema = z.object({
  v: z.literal(1),
  kind: z.literal("snapshot"),
  snapshotN: z.number().int().min(1),
  createdAt: z.string().min(1),
  /** Какой seq КАЖДОГО устройства включён в снапшот (по нему батчи пропускаются). */
  covered: z.record(z.string(), z.number().int().min(0)),
  /** { store: [сущности] } — слитый итог. */
  entities: z.record(z.string(), z.array(changeEntity)),
});

/**
 * Рукописные типы (zod-схемы выше — только валидация при разборе: passthrough
 * zod-типы требуют index signature, которого у SyncableEntity нет).
 */
export interface BatchChange {
  store: string;
  entity: SyncableEntity;
}

export interface SyncBatch {
  v: 1;
  kind: "batch";
  batchId: string;
  deviceId: string;
  createdAt: string;
  changes: BatchChange[];
}

export interface SyncPointer {
  v: 1;
  kind: "pointer";
  deviceId: string;
  lastSeenAt: string;
  acked: Record<string, number>;
  snapshotN: number;
}

export interface SyncSnapshot {
  v: 1;
  kind: "snapshot";
  snapshotN: number;
  createdAt: string;
  covered: Record<string, number>;
  entities: Record<string, SyncableEntity[]>;
}

/** seq → имя файла: 12 цифр с ведущими нулями (лексикография = порядок). */
export function padSeq(seq: number): string {
  return String(seq).padStart(12, "0");
}

export function batchPath(deviceId: string, seq: number): string {
  return `batches/${encodeURIComponent(deviceId)}/${padSeq(seq)}.json`;
}

export function pointerPath(deviceId: string): string {
  return `pointers/${encodeURIComponent(deviceId)}.json`;
}

export function snapshotPath(n: number): string {
  return `snapshot-${padSeq(n)}.json`;
}

export function parseBatchFile(fileName: string, text: string): SyncBatch {
  const parsed = syncBatchSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`Битый батч ${fileName}: ${parsed.error.issues[0]?.message ?? "schema"}`);
  const batch = parsed.data as unknown as SyncBatch;
  // Имя файла обязано совпадать с содержимым (защита от подмены/перемешивания).
  const expected = batchPath(batch.deviceId, Number(batch.batchId));
  if (fileName !== expected) {
    throw new Error(`Батч ${fileName}: имя не совпадает с содержимым (${expected})`);
  }
  return batch;
}

export function parsePointerFile(fileName: string, text: string): SyncPointer {
  const parsed = pointerSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`Битый указатель ${fileName}: ${parsed.error.issues[0]?.message ?? "schema"}`);
  const pointer = parsed.data as unknown as SyncPointer;
  const expected = pointerPath(pointer.deviceId);
  if (fileName !== expected) {
    throw new Error(`Указатель ${fileName}: имя не совпадает с содержимым (${expected})`);
  }
  return pointer;
}

export function parseSnapshotFile(fileName: string, text: string): SyncSnapshot {
  const parsed = snapshotSchema.safeParse(JSON.parse(text));
  if (!parsed.success) throw new Error(`Битый снапшот ${fileName}: ${parsed.error.issues[0]?.message ?? "schema"}`);
  const snapshot = parsed.data as unknown as SyncSnapshot;
  if (fileName !== snapshotPath(snapshot.snapshotN)) {
    throw new Error(`Снапшот ${fileName}: имя не совпадает с содержимым`);
  }
  return snapshot;
}

/** Разбор имени батча batches/<dev>/<seq>.json → { deviceId, seq }. */
export function parseBatchName(path: string): { deviceId: string; seq: number } | null {
  const m = /^batches\/([^/]+)\/(\d{12})\.json$/.exec(path);
  if (!m) return null;
  const seq = Number(m[2]);
  if (!Number.isFinite(seq) || seq <= 0) return null;
  return { deviceId: decodeURIComponent(m[1]), seq };
}

/** Разбор имени снапшота snapshot-<n>.json → n. */
export function parseSnapshotName(path: string): number | null {
  const m = /^snapshot-(\d{12})\.json$/.exec(path);
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 ? n : null;
}

/** Порядок применения: снапшоты до батчей, батчи по (deviceId, seq). */
export function sortBatchPaths(paths: readonly string[]): string[] {
  return [...paths].sort((a, b) => {
    const pa = parseBatchName(a);
    const pb = parseBatchName(b);
    if (pa && pb) return pa.deviceId < pb.deviceId ? -1 : pa.deviceId > pb.deviceId ? 1 : pa.seq - pb.seq;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Фильтр синхронизации (по ТЗ: ExchangeRate синхронизируется ТОЛЬКО manual).
 * Авто-курсы (source === "auto") не входят в батчи/снапшоты — на каждом
 * устройстве они свои (появятся в T3.6 вместе с ручным редактированием).
 */
export function isSyncableEntity(store: string, entity: Record<string, unknown>): boolean {
  if (store === STORE.exchangeRates) return entity.source === "manual";
  return true;
}

/** Игнор-лист для pull: авто-курсы и записи из несинхронизируемых store. */
export function filterBatchChanges(changes: readonly BatchChange[]): BatchChange[] {
  return changes.filter(
    (c) => SYNCED_STORES.includes(c.store as SyncedStore) && isSyncableEntity(c.store, c.entity as unknown as Record<string, unknown>),
  );
}
