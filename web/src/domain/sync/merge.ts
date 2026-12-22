/**
 * LWW-слияние синхронизируемых сущностей (T2.3/T2.7): побеждает более свежий
 * updatedAt; при равенстве — лексикографически больший deviceId (то же
 * правило, что в backup.ts remoteWins — единая семантика «Объединить»).
 *
 * Правила:
 *  - tombstone (deletedAt != null) — обычная запись: свежий tombstone
 *    «побеждает» старую живую запись (удаление распространяется);
 *  - «время» tombstone = max(updatedAt, deletedAt) (при удалении обе метки
 *    совпадают; расхождение — защита от воскрешения записи чужой правкой,
 *    метка которой старше самого удаления);
 *  - СТАРАЯ запись НИКОГДА не воскрешает tombstone;
 *  - обмен идёт ПОЛНЫМИ снимками сущностей (не диффами) — конфликтов полей
 *    нет, есть только конфликт записей.
 */

export interface MergeableEntity {
  id: string;
  updatedAt: string;
  deletedAt: string | null;
  deviceId: string;
}

export interface MergeStats {
  applied: number; // применено (нет локальной / удалённая свежее)
  skipped: number; // локальная свежее или равная — применять нечего
  tombstones: number; // из применённых — tombstone
}

/**
 * «Время» записи для LWW: updatedAt; для tombstone — max(updatedAt, deletedAt)
 * (см. правила в шапке файла).
 */
export function effectiveUpdatedAt(e: MergeableEntity): string {
  return e.deletedAt !== null && e.deletedAt > e.updatedAt ? e.deletedAt : e.updatedAt;
}

/**
 * «remote» побеждает? Эффективное время больше; при равенстве deviceId больше.
 * Единое правило с backup.ts (LWW: updatedAt → deviceId).
 */
export function remoteWins(local: MergeableEntity, remote: MergeableEntity): boolean {
  const la = effectiveUpdatedAt(local);
  const ra = effectiveUpdatedAt(remote);
  if (ra !== la) return ra > la;
  return String(remote.deviceId) > String(local.deviceId);
}

/**
 * Чистое слияние: local — карта текущих записей (в т.ч. tombstones),
 * remote — входящие изменения. Возвращает СПИСОК записей для записи в БД
 * (только те, где удалённая запись выигрывает). Локальные записи не мутируются.
 */
export function mergeRemoteChanges<T extends MergeableEntity>(
  local: ReadonlyMap<string, T>,
  remote: readonly T[],
): { toWrite: T[]; stats: MergeStats } {
  const toWrite: T[] = [];
  const stats: MergeStats = { applied: 0, skipped: 0, tombstones: 0 };
  for (const r of remote) {
    const l = local.get(r.id);
    if (l === undefined || remoteWins(l, r)) {
      toWrite.push(r);
      stats.applied += 1;
      if (r.deletedAt) stats.tombstones += 1;
    } else {
      stats.skipped += 1;
    }
  }
  return { toWrite, stats };
}

// ---------------------------------------------------------------------------
// Дрейф часов (T2.7): смещение собственных часов относительно других устройств
// ---------------------------------------------------------------------------

/**
 * Медиана смещения (remote.createdAt − собственное время) по входящим меткам.
 * Порог по умолчанию 120 с: LWW-правило работает и при дрейфе (данные не
 * теряются), но при большом смещении пользователь должен поправить дату/время,
 * иначе «свежие» правки одного устройства будут системно проигрывать.
 *
 * Возвращает смещение в мс: положительное — часы ЭТОГО устройства отстают от
 * остальных (у остальных «будущее»), отрицательное — спешат. null — данных
 * для оценки нет или дрейф в пределах порога.
 */
export function detectClockDrift(
  ownNowIso: string,
  remoteTimes: readonly string[],
  thresholdMs = 120_000,
): number | null {
  if (remoteTimes.length === 0) return null;
  const own = Date.parse(ownNowIso);
  if (Number.isNaN(own)) return null;
  const offsets: number[] = [];
  for (const t of remoteTimes) {
    const parsed = Date.parse(t);
    if (!Number.isNaN(parsed)) offsets.push(parsed - own);
  }
  if (offsets.length === 0) return null;
  offsets.sort((a, b) => a - b);
  const mid = Math.floor(offsets.length / 2);
  const median = offsets.length % 2 === 1 ? offsets[mid] : Math.round((offsets[mid - 1] + offsets[mid]) / 2);
  if (Math.abs(median) <= thresholdMs) return null;
  return median;
}
