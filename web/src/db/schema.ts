/**
 * Целевая схема данных v2 — единый контракт для Web, Android и Sync.
 * Источник: ТЗ «Казначей» v1.1, раздел 2 (T0.5).
 *
 * Правила:
 *  - Идентификаторы: только UUIDv4/ULID (детерминированные для
 *    автоплатежей, курсов и FamilySettings).
 *  - Деньги: только целые минорные единицы (amountMinor), без float.
 *  - Метаданные синхронизации (SyncableEntity) обязательны для каждой
 *    синхронизируемой сущности.
 */

export type CurrencyCode = string; // ISO 4217 uppercase, напр. "RUB", "USD", "EUR"

export type ScopeFilter =
  | "shared_and_mine" // "Общие и мои" (дефолт во всём приложении)
  | "shared_only" // "Только общие"
  | "all_family" // "Вся семья"
  | "mine_only"; // "Только мои"

export interface SyncableEntity {
  id: string; // UUIDv4 / ULID (для автоплатежей, курсов и FamilySettings — детерминированный ID)
  updatedAt: string; // UTC ISO-8601
  deletedAt: string | null; // soft-delete tombstone (null = активна)
  deviceId: string; // ID устройства (Device.id), внёсшего последнее изменение
  authorId: string; // ID участника семьи (Member.id), внёсшего последнее изменение
}

export interface Member extends SyncableEntity {
  name: string;
  color: string; // HEX для бейджа
  avatarInitial: string; // 1 символ
}

export interface Device extends SyncableEntity {
  id: string; // совпадает с LocalDeviceSettings.deviceId
  memberId: string; // FK → Member.id
  label: string;
  platform: "android" | "web";
  lastSeenAt: string; // UTC ISO последнего успешного синка
  isRevoked: boolean;
}

export interface FamilySettings extends SyncableEntity {
  id: "family_settings";
  baseCurrency: CurrencyCode;
  budgetPeriodStartDay: number; // 1..28
  defaultScopeFilter: ScopeFilter;
}

export interface Account extends SyncableEntity {
  name: string;
  type: "cash" | "debit" | "credit" | "savings" | "debt";
  currency: CurrencyCode;
  initialBalanceMinor: number; // может быть отрицательным для кредитки
  ownerMemberId: string; // FK → Member.id
  visibility: "shared" | "personal";
  icon: string;
  color: string;
  sortOrder: number;
  isArchived: boolean;
  includeInTotal: boolean;
}

export interface Category extends SyncableEntity {
  name: string;
  type: "income" | "expense";
  icon: string;
  color: string;
  sortOrder: number;
  isArchived: boolean;
}

export interface Tag extends SyncableEntity {
  name: string; // без "#"
  color: string;
}

export interface Transaction extends SyncableEntity {
  type: "income" | "expense" | "transfer";
  amountMinor: number; // > 0, в валюте `currency`
  currency: CurrencyCode;
  baseCurrencyCode: CurrencyCode; // снимок FamilySettings.baseCurrency на момент создания
  exchangeRateToBase: number; // 1 currency = rate baseCurrencyCode (1.0 если валюты совпадают)
  accountId: string; // всегда обязательный FK → Account.id (для transfer — счёт-источник)
  toAccountId: string | null; // только для type === "transfer"
  toAmountMinor: number | null; // сумма зачисления (для кросс-валютного transfer)
  feeMinor: number; // комиссия перевода в валюте `currency` (>= 0; см. T1.1)
  categoryId: string | null; // null только для type === "transfer"
  date: string; // "YYYY-MM-DD"
  description: string;
  tagIds: string[];
  recurringRuleId: string | null;
  debtId: string | null;
  debtAction: "open" | "repayment" | "adjustment" | null;
  importBatchId: string | null;
  createdAt: string;
  receiptId: string | null;
}

export interface RecurringRule extends SyncableEntity {
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: CurrencyCode;
  accountId: string;
  toAccountId: string | null;
  categoryId: string | null;
  description: string;
  tagIds: string[];
  frequency: "daily" | "weekly" | "monthly" | "yearly";
  interval: number; // каждые N дней/недель/месяцев/лет
  daysOfWeek: number[] | null; // 1..7 (ISO: 1=Пн .. 7=Вс), при frequency === "weekly"
  dayOfMonth: number | null; // 1..31 или -1 ("последний день месяца"), при monthly
  startDate: string; // "YYYY-MM-DD"
  endDate: string | null;
  lastAppliedDate: string | null;
  skippedDates: string[];
  isPaused: boolean;
}

export interface Budget extends SyncableEntity {
  categoryId: string; // FK → Category.id или "__total__"
  amountMinor: number; // лимит > 0
  currency: CurrencyCode;
  periodStartDay: number;
  monthKey: string; // "YYYY-MM" расчётного периода
  rolloverEnabled: boolean;
  isLocked: boolean;
}

export interface Goal extends SyncableEntity {
  name: string;
  targetMinor: number;
  currency: CurrencyCode;
  linkedAccountId: string;
  targetDate: string | null;
  icon: string;
  color: string;
  isCompleted: boolean;
}

export interface Debt extends SyncableEntity {
  direction: "i_owe" | "owed_to_me";
  counterparty: string;
  principalMinor: number;
  currency: CurrencyCode;
  accountId: string | null; // null = устный/наличный долг без счёта
  dueDate: string | null;
  description: string;
  isClosed: boolean;
}

export interface DebtPayment extends SyncableEntity {
  debtId: string;
  kind: "repayment" | "increase";
  amountMinor: number;
  date: string;
  note: string;
  linkedTxId: string | null;
}

export interface ExchangeRate extends SyncableEntity {
  id: string; // детерминированный: "rate:${from}_${to}"
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  rate: number;
  source: "auto" | "manual";
}

/**
 * T4.1 (v2.0.0): секрет ПИНа — ТОЛЬКО соль/хэш/параметры (PBKDF2-SHA256,
 * Web Crypto). Сам ПИН нигде не хранится; сброс при утере без биометрии —
 * только очисткой данных приложения. Строго локально, НЕ синхронизируется.
 */
export interface PinSecret {
  salt: string; // base64, 16 случайных байт
  hash: string; // base64, 256 бит PBKDF2-SHA256
  iterations: number; // >= 100000
}

export interface LocalDeviceSettings {
  deviceId: string; // UUIDv4 этого устройства (совпадает с Device.id)
  currentMemberId: string;
  theme: "light" | "dark" | "system";
  hideAmounts: boolean;
  hapticsEnabled: boolean;
  pinEnabled: boolean;
  biometricEnabled: boolean;
  autoLockSeconds: 0 | 60 | 300;
  /** T4.1 (v2.0.0): хэш ПИНа (есть только когда ПИН установлен). */
  pin?: PinSecret;
  /** T4.1: персистентный счётчик ошибок ПИНа (не сбрасывается перезапуском APK). */
  pinFailedAttempts?: number;
  /** T4.1: заблокировано до (UTC ISO) — после 5 ошибок, таймаут нарастающий. */
  pinLockUntil?: string | null;
  lastUsedAccountByType: Partial<Record<"income" | "expense" | "transfer", string>>;
  lastCursor: string | null;
  firedBudgetAlerts: string[];
  reminderConfig: {
    recurringEnabled: boolean;
    recurringTime: string;
    budgetAlertsEnabled: boolean;
    eveningEnabled: boolean;
    eveningTime: string;
  };
  /** Служебные поля Этапа 0 (локальные, не синхронизируются). */
  migratedV1: boolean; // миграция v1 → v2 выполнена
  migrationSnapshotAt: string | null; // когда был сделан снимок v1
  /**
   * Конфиг синхронизации Этапа 2 (T2.1/T2.2): НЕ-секретные поля. Секреты
   * (familyKey, пароль приложения Яндекса) на Android — в
   * EncryptedSharedPreferences (мост secureGet/securePut), в браузере —
   * в syncSecrets этого же объекта (IndexedDB same-origin, решение v1.6.0).
   */
  sync?: LocalSyncState;
  /**
   * Секреты синхронизации для БРАУЗЕРА (без нативного моста). На Android
   * всегда пусто — там EncryptedSharedPreferences (T2.2).
   */
  syncSecrets?: { familyKey?: string; webdavCreds?: string };
}

/** Локальное состояние синхронизации устройства (не синхронизируется). */
export interface LocalSyncState {
  enabled: boolean;
  familyId: string; // имя каталога на Диске: /Kaznachei/<familyId>/
  webdavLogin: string; // логин Яндекса (не секрет); для gdrive — пустая строка
  label: string; // имя семьи (для списка устройств)
  /** v1.7.0: транспорт синхронизации. Отсутствие поля = webdav (совместимость с v1.6.x). */
  provider?: "webdav" | "gdrive";
  connectedAt: string; // UTC ISO
  lastSyncAt: string | null; // UTC ISO последней успешной попытки
  lastOutcome: SyncOutcome | null;
  /** deviceId источника → максимальный применённый seq его батчей (T2.1). */
  acked: Record<string, number>;
  /** Последний применённый snapshot (компактация). */
  snapshotN: number;
}

/** Итог последней попытки синка (для индикатора статуса, T2.6). */
export interface SyncOutcome {
  at: string; // UTC ISO
  ok: boolean;
  pushed: number;
  pulled: number;
  compacted: number;
  driftMs: number | null; // дрейф часов (null — в пределах порога)
  error?: string; // текст ошибки при ok === false
}

export interface SyncOutboxItem {
  seq: number; // локальный auto-increment для порядка отправки
  entityType: string;
  entityId: string;
  updatedAt: string;
}

export interface ImportBatch {
  id: string;
  importedAt: string;
  filename: string;
  accountId: string;
  rowCount: number;
  revertedAt: string | null;
}

/**
 * Локальные шаблоны быстрых операций («Кофе 250») — перенос из v1.4.0
 * (transactions с is_template = true). Локальный store, в sync Этапа 2
 * не входит (решение Этапа 0, зафиксировано в отчёте).
 */
export interface Template {
  id: string;
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: CurrencyCode;
  accountId: string;
  toAccountId: string | null;
  categoryId: string | null;
  description: string;
  createdAt: string;
  updatedAt: string;
}

/** Запись снимка v1 в store `_migration_backup_v1`. */
export interface MigrationBackupEntry {
  key: string; // имя legacy-store: accounts | categories | transactions | recurring | settings
  items: unknown[];
}
