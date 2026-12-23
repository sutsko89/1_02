/**
 * Репозиторий v2: типизированный CRUD над IndexedDB для UI.
 * Все мутации синхронизируемых сущностей проставляют SyncableEntity-метаданные
 * (deviceId/authorId/updatedAt; deletedAt для мягкого удаления).
 *
 * Этап 1 (v1.5): переводы с комиссией (T1.1), теги (T1.2), архивация категорий
 * вместо удаления (T1.2.3), Undo/дублирование ленты (T1.6), бюджеты от дня
 * зарплаты с блокировкой прошлых периодов (T1.5), повторы: пауза/пропуск/
 * применить сейчас (T1.4).
 */
import {
  Account,
  Budget,
  Category,
  Debt,
  DebtPayment,
  Device,
  ExchangeRate,
  FamilySettings,
  Goal,
  LocalDeviceSettings,
  Member,
  RecurringRule,
  Tag,
  Template,
  Transaction,
} from "./schema";
import {
  STORE,
  StoreName,
  MultiStoreEntry,
  clearStore,
  deleteKey,
  getAll,
  getOne,
  onDataChanged,
  putMany,
  putOne,
  putManyWithOutbox,
  putWithOutbox,
  putMultiWithOutbox,
} from "./db";
import { uuid, recurringTxId, exchangeRateId, autoExchangeRateId } from "./ids";
import { accountBalance as domainAccountBalance } from "@/domain/balance";
import { localTodayIso } from "@/domain/format";
import { pickRate, toRateLike, refreshAutoRatesFromCbr, RateFetchResult } from "@/domain/rates";
import { debtActionFor, debtRemaining, debtTxType, isDebtClosed } from "@/domain/debts";
import { matchesSearch } from "@/domain/search";
// v2.0.0 (T4.2/T4.3): после мутаций операции/бюджета — пороги 80%/100%,
// ReminderState, WidgetState (строго локально; циклический импорт безопасен —
// вызовы только внутри функций).
import { notifyAfterDataChange } from "@/domain/notifications";

export interface RepoContext {
  deviceId: string;
  authorId: string;
  baseCurrency: string;
}

let ctx: RepoContext | null = null;

export function setRepoContext(value: RepoContext): void {
  ctx = value;
}

/** Текущий контекст (v1.6.0): для бэкапа/синка; null до установки. */
export function getRepoContext(): RepoContext | null {
  return ctx;
}

function requireCtx(): RepoContext {
  if (!ctx) throw new Error("RepoContext не установлен (setRepoContext)");
  return ctx;
}

function nowUtc(): string {
  return new Date().toISOString();
}

function stamp<T extends { updatedAt?: string; deletedAt?: string | null }>(
  entity: T,
  deleted: boolean | null = null,
): T & { updatedAt: string; deletedAt: string | null } {
  const c = requireCtx();
  return {
    ...entity,
    updatedAt: nowUtc(),
    deletedAt: deleted === null ? entity.deletedAt ?? null : deleted ? nowUtc() : null,
    deviceId: c.deviceId,
    authorId: c.authorId,
  } as T & { updatedAt: string; deletedAt: string | null };
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export async function listAccounts(includeArchived = false): Promise<Account[]> {
  const db = getDb();
  const all = await getAll<Account>(db, STORE.accounts);
  const active = all.filter((a) => !a.deletedAt);
  const filtered = includeArchived ? active : active.filter((a) => !a.isArchived);
  return filtered.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
}

export async function saveAccount(input: Partial<Account> & { id?: string }): Promise<Account> {
  const existing = input.id ? await getOne<Account>(getDb(), STORE.accounts, input.id) : undefined;
  const account: Account = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    name: input.name ?? existing?.name ?? "",
    type: input.type ?? existing?.type ?? "debit",
    currency: input.currency ?? existing?.currency ?? requireCtx().baseCurrency,
    initialBalanceMinor: input.initialBalanceMinor ?? existing?.initialBalanceMinor ?? 0,
    // v1.6.1 (баг v1.6.0): input затирался fallback-ом — visibility="personal"
    // и ownerMemberId из формы молча превращались в "shared"/старого автора.
    ownerMemberId: input.ownerMemberId ?? existing?.ownerMemberId ?? requireCtx().authorId,
    visibility: input.visibility ?? existing?.visibility ?? "shared",
    icon: input.icon ?? existing?.icon ?? "💳",
    color: input.color ?? existing?.color ?? "#2E7D32",
    sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    isArchived: input.isArchived ?? existing?.isArchived ?? false,
    includeInTotal: input.includeInTotal ?? existing?.includeInTotal ?? true,
  } as Account) as Account;
  // Этап 2: сущность + outbox в одной транзакции; один stamp — updatedAt
  // в outbox совпадает с записанной сущностью.
  const savedAccount = stamp(account) as unknown as Account;
  await putWithOutbox(getDb(), STORE.accounts, savedAccount, savedAccount.id, savedAccount.updatedAt);
  // v2.1.2 (P2): пороги бюджета/ReminderState/WidgetState обновляются сразу
  // после мутации счёта (раньше виджет молчал до следующего sync).
  notifyAfterDataChange();
  return savedAccount;
}

/** Мягкое удаление счёта (операции сохраняются, счёт помечается удалённым). */
export async function deleteAccount(id: string): Promise<void> {
  const existing = await getOne<Account>(getDb(), STORE.accounts, id);
  if (!existing) return;
  const tombstoneAccount = stamp({ ...existing, isArchived: true }, true);
  await putWithOutbox(getDb(), STORE.accounts, tombstoneAccount, tombstoneAccount.id, tombstoneAccount.updatedAt);
  notifyAfterDataChange(); // v2.1.2 (P2): виджет/напоминания сразу
}

// ---------------------------------------------------------------------------
// Categories (архивация вместо удаления — T1.2.3)
// ---------------------------------------------------------------------------

export async function listCategories(opts: { activeOnly?: boolean; type?: "income" | "expense" } = {}): Promise<Category[]> {
  const all = await getAll<Category>(getDb(), STORE.categories);
  let items = all.filter((c) => !c.deletedAt);
  if (opts.activeOnly) items = items.filter((c) => !c.isArchived);
  if (opts.type) items = items.filter((c) => c.type === opts.type);
  return items.sort(
    (a, b) => (a.type.localeCompare(b.type) || a.name.localeCompare(b.name)),
  );
}

export async function saveCategory(input: Partial<Category> & { id?: string }): Promise<Category> {
  const existing = input.id ? await getOne<Category>(getDb(), STORE.categories, input.id) : undefined;
  const category: Category = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    name: input.name ?? existing?.name ?? "",
    type: input.type ?? existing?.type ?? "expense",
    icon: input.icon ?? existing?.icon ?? "",
    color: input.color ?? existing?.color ?? "",
    sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    isArchived: input.isArchived ?? existing?.isArchived ?? false,
  } as Category) as Category;
  const savedCategory = stamp(category) as unknown as Category;
  await putWithOutbox(getDb(), STORE.categories, savedCategory, savedCategory.id, savedCategory.updatedAt);
  return savedCategory;
}

/**
 * Архивация категории (T1.2.3): скрыта из формы нового ввода, но видна в
 * истории и отчётах; старые операции НЕ перепривязываются и НЕ удаляются.
 */
export async function archiveCategory(id: string, archived = true): Promise<void> {
  const existing = await getOne<Category>(getDb(), STORE.categories, id);
  if (!existing) return;
  const archivedCategory = stamp({ ...existing, isArchived: archived });
  await putWithOutbox(getDb(), STORE.categories, archivedCategory, archivedCategory.id, archivedCategory.updatedAt);
}

/**
 * Удаление категории — tombstone (v1.5.1: подготовка к синку Этапа 2 —
 * жёсткое удаление при синке «воскресает» записи на других устройствах).
 * Категории с операциями по-прежнему не удаляются (T1.2.3: архивация вместо
 * удаления) — иначе бросает ошибку.
 */
export async function deleteCategory(id: string): Promise<void> {
  const existing = await getOne<Category>(getDb(), STORE.categories, id);
  if (!existing) return;
  const txs = await getAll<Transaction>(getDb(), STORE.transactions);
  if (txs.some((t) => t.categoryId === id && !t.deletedAt)) {
    throw new Error("Категория с операциями не удаляется — используйте архивацию");
  }
  const tombstoneCategory = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.categories, tombstoneCategory, tombstoneCategory.id, tombstoneCategory.updatedAt);
}

// ---------------------------------------------------------------------------
// Tags (T1.2.4)
// ---------------------------------------------------------------------------

export async function listTags(): Promise<Tag[]> {
  const items = await getAll<Tag>(getDb(), STORE.tags);
  return items.filter((t) => !t.deletedAt).sort((a, b) => a.name.localeCompare(b.name));
}

/** Нормализация имени тега: без "#", trim, без дублей (lowercase-сравнение). */
export async function saveTag(input: Partial<Tag> & { id?: string; name: string }): Promise<Tag> {
  const name = (input.name ?? "").replace(/^#+/, "").trim();
  if (!name) throw new Error("Имя тега не может быть пустым");
  if (name.length > 32) throw new Error("Имя тега не должно превышать 32 символа");
  const existing = input.id ? await getOne<Tag>(getDb(), STORE.tags, input.id) : undefined;
  const all = await getAll<Tag>(getDb(), STORE.tags);
  const duplicate = all.find(
    (t) => !t.deletedAt && t.id !== input.id && t.name.toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) throw new Error(`Тег «#${name}» уже существует`);
  const tag: Tag = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    name,
    color: input.color ?? existing?.color ?? "#2E7D32",
  } as Tag) as Tag;
  const savedTag = stamp(tag) as unknown as Tag;
  await putWithOutbox(getDb(), STORE.tags, savedTag, savedTag.id, savedTag.updatedAt);
  return savedTag;
}

/** Мягкое удаление тега (tombstone); ссылки в операциях остаются (фильтр пуст). */
export async function deleteTag(id: string): Promise<void> {
  const existing = await getOne<Tag>(getDb(), STORE.tags, id);
  if (!existing) return;
  const tombstoneTag = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.tags, tombstoneTag, tombstoneTag.id, tombstoneTag.updatedAt);
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

/**
 * v2.0.0 (B0.2, живой тест v1.8.1 — подвисания при переключении вкладок):
 * кэш снимка чтения STORE.transactions. Раньше Обзор за ОДИН тап делал до
 * 6 полных сканов ленты (2× listTransactions + 2× balancesForAccounts +
 * 2× listAllTransactionIds), а Календарь/Цели/Статистика — по 2–3 скана.
 *
 * Один getAll() → и активные операции, и Set всех id ВКЛЮЧАЯ tombstones
 * (v1.8.1 P1.4: прогноз без «воскрешения» удалённых автоплатежей), и балансы.
 * Сброс СТРОГО по notifyDataChanged(): любой put/delete через db.ts,
 * восстановление бэкапа и синк-пул инвалидируют кэш синхронно (onDataChanged),
 * поэтому устареть он не может.
 */
export interface TxSnapshot {
  /** Все записи, ВКЛЮЧАЯ tombstones. */
  all: Transaction[];
  /** Только активные (deletedAt === null) — в порядке store. */
  active: Transaction[];
  /** id ВСЕХ записей, включая tombstones. */
  allIds: Set<string>;
}

let txSnapshotCache: TxSnapshot | null = null;

/** Сброс кэша снимка (ручной; основной путь — подписка onDataChanged ниже). */
export function invalidateTxSnapshot(): void {
  txSnapshotCache = null;
}

onDataChanged(() => {
  txSnapshotCache = null;
});

/** Единственное чтение ленты операций для всех вкладок (кэш на чтение). */
export async function loadTxSnapshot(): Promise<TxSnapshot> {
  if (txSnapshotCache) return txSnapshotCache;
  const all = await getAll<Transaction>(getDb(), STORE.transactions);
  const active: Transaction[] = [];
  const allIds = new Set<string>();
  for (const t of all) {
    allIds.add(t.id);
    if (!t.deletedAt) active.push(t);
  }
  txSnapshotCache = { all, active, allIds };
  return txSnapshotCache;
}

export interface TxFilter {
  type?: "income" | "expense" | "transfer";
  categoryId?: string | null;
  accountId?: string | null;
  tagId?: string | null;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

export interface EnrichedTx extends Transaction {
  categoryName: string;
  accountName: string;
  accountToName: string;
  tagNames: string[];
  authorName: string;
}

export async function listTransactions(filter: TxFilter = {}, snapshot?: TxSnapshot): Promise<EnrichedTx[]> {
  const db = getDb();
  const snap = snapshot ?? (await loadTxSnapshot());
  const [, cats, accs, tags, members] = await Promise.all([
    Promise.resolve(snap),
    getAll<Category>(db, STORE.categories),
    getAll<Account>(db, STORE.accounts),
    getAll<Tag>(db, STORE.tags),
    getAll<Member>(db, STORE.members),
  ]);
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const accLabel = new Map(accs.map((a) => [a.id, `${a.icon} ${a.name}`.trim()]));
  const tagName = new Map(tags.map((t) => [t.id, t.name]));
  const memberName = new Map(members.map((m) => [m.id, m.name]));
  let items = snap.active.slice();
  if (filter.type) items = items.filter((t) => t.type === filter.type);
  if (filter.categoryId != null) items = items.filter((t) => t.categoryId === filter.categoryId);
  if (filter.accountId != null)
    items = items.filter((t) => t.accountId === filter.accountId || t.toAccountId === filter.accountId);
  if (filter.tagId != null) items = items.filter((t) => t.tagIds.includes(filter.tagId!));
  if (filter.dateFrom) items = items.filter((t) => t.date >= filter.dateFrom!);
  if (filter.dateTo) items = items.filter((t) => t.date <= filter.dateTo!);
  const enriched: EnrichedTx[] = items.map((t) => ({
    ...t,
    categoryName: t.categoryId ? catName.get(t.categoryId) ?? "" : "",
    accountName: accLabel.get(t.accountId) ?? "",
    accountToName: t.toAccountId ? accLabel.get(t.toAccountId) ?? "" : "",
    tagNames: t.tagIds.map((id) => tagName.get(id) ?? "").filter(Boolean),
    authorName: memberName.get(t.authorId) ?? "",
  }));
  const sorted = enriched.sort(
    (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt.localeCompare(a.createdAt)),
  );
  if (filter.search) {
    // Кириллический поиск (T1.6.4): нормализация ru-RU + ё→е, "%" и "_" —
    // буквально; поиск по описанию, категории, тегам, счетам, дате и сумме.
    return sorted.filter((t) =>
      matchesSearch(
        {
          description: t.description,
          categoryName: t.categoryName,
          accountName: t.accountName,
          accountToName: t.accountToName,
          tagNames: t.tagNames,
          date: t.date,
          amountMajor: t.amountMinor / 100,
        },
        filter.search ?? "",
      ),
    );
  }
  return sorted;
}

export interface TxInput {
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: string;
  accountId: string;
  toAccountId?: string | null;
  /** Сумма зачисления (кросс-валютный transfer), в валюте счёта зачисления. */
  toAmountMinor?: number | null;
  /** Комиссия перевода в валюте счёта-источника (>= 0, T1.1). */
  feeMinor?: number;
  categoryId?: string | null;
  date: string;
  description: string;
  tagIds?: string[];
  /** Курс 1 currency = rate baseCurrencyCode; по умолчанию — из ExchangeRate или 1. */
  exchangeRateToBase?: number;
  /** Для автоплатежей (T1.4): ссылка на правило повтора. */
  recurringRuleId?: string | null;
}

/** Валидация перевода (T1.1.5): разные счета, суммы > 0, комиссия >= 0. */
export function validateTransferFields(input: TxInput): string | null {
  if (!input.accountId) return "Выберите счёт списания";
  if (!input.toAccountId) return "Выберите счёт зачисления";
  if (input.accountId === input.toAccountId) return "Счета списания и зачисления должны быть разными";
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) return "Сумма списания должна быть положительным числом";
  const fee = input.feeMinor ?? 0;
  if (!Number.isInteger(fee) || fee < 0) return "Комиссия не может быть отрицательной";
  const toAmount = input.toAmountMinor ?? null;
  if (toAmount !== null && (!Number.isInteger(toAmount) || toAmount <= 0)) return "Сумма зачисления должна быть положительным числом";
  return null;
}

async function resolveExchangeRate(currency: string, baseCurrencyCode: string, explicit?: number): Promise<number> {
  if (currency === baseCurrencyCode) return 1.0;
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
  // v1.8.1: tombstones исключены — удалённый ручной курс сразу перестаёт выбираться.
  const rates = (await getAll<ExchangeRate>(getDb(), STORE.exchangeRates)).filter((r) => !r.deletedAt);
  return pickRate(rates.map(toRateLike), currency, baseCurrencyCode) ?? 1.0;
}

export async function saveTransaction(input: TxInput, existingId?: string): Promise<Transaction> {
  const c = requireCtx();
  const existing = existingId
    ? await getOne<Transaction>(getDb(), STORE.transactions, existingId)
    : undefined;
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error("Сумма операции должна быть положительным числом");
  }
  if (input.type === "transfer") {
    const error = validateTransferFields(input);
    if (error) throw new Error(error);
  } else if (input.accountId === input.toAccountId && input.toAccountId) {
    throw new Error("Счета списания и зачисления должны быть разными");
  }
  const feeMinor = input.type === "transfer" ? Math.max(0, Math.round(input.feeMinor ?? 0)) : 0;
  const baseCurrencyCode = c.baseCurrency;
  const exchangeRateToBase = await resolveExchangeRate(input.currency, baseCurrencyCode, input.exchangeRateToBase);
  const tx: Transaction = stamp({
    ...(existing ?? {}),
    type: input.type,
    amountMinor: input.amountMinor,
    currency: input.currency,
    baseCurrencyCode,
    exchangeRateToBase,
    accountId: input.accountId,
    toAccountId: input.type === "transfer" ? input.toAccountId ?? null : null,
    toAmountMinor: input.type === "transfer" ? input.toAmountMinor ?? null : null,
    feeMinor,
    categoryId: input.type === "transfer" ? null : input.categoryId ?? existing?.categoryId ?? null,
    date: input.date,
    description: input.description,
    tagIds: input.tagIds ?? existing?.tagIds ?? [],
    recurringRuleId: input.recurringRuleId ?? existing?.recurringRuleId ?? null,
    debtId: existing?.debtId ?? null,
    debtAction: existing?.debtAction ?? null,
    importBatchId: existing?.importBatchId ?? null,
    createdAt: existing?.createdAt ?? nowUtc(),
    receiptId: existing?.receiptId ?? null,
    id: existingId ?? uuid(),
  } as Transaction) as Transaction;
  const savedTx = stamp(tx) as unknown as Transaction;
  await putWithOutbox(getDb(), STORE.transactions, savedTx, savedTx.id, savedTx.updatedAt);
  notifyAfterDataChange(); // T4.2: пороги бюджета / ReminderState / WidgetState
  return savedTx;
}

export async function saveManyTransactions(items: TxInput[]): Promise<Transaction[]> {
  const c = requireCtx();
  const now = nowUtc();
  const txs: Transaction[] = [];
  for (const input of items) {
    const baseCurrencyCode = c.baseCurrency;
    const exchangeRateToBase = await resolveExchangeRate(input.currency, baseCurrencyCode, input.exchangeRateToBase);
    txs.push(
      stamp({
        type: input.type,
        amountMinor: input.amountMinor,
        currency: input.currency,
        baseCurrencyCode,
        exchangeRateToBase,
        accountId: input.accountId,
        toAccountId: input.type === "transfer" ? input.toAccountId ?? null : null,
        toAmountMinor: input.type === "transfer" ? input.toAmountMinor ?? null : null,
        feeMinor: input.type === "transfer" ? Math.max(0, Math.round(input.feeMinor ?? 0)) : 0,
        categoryId: input.type === "transfer" ? null : input.categoryId ?? null,
        date: input.date,
        description: input.description,
        tagIds: input.tagIds ?? [],
        recurringRuleId: input.recurringRuleId ?? null,
        debtId: null,
        debtAction: null,
        importBatchId: null,
        createdAt: now,
        receiptId: null,
        id: uuid(),
      } as unknown as Transaction),
    );
  }
  const stamped = txs.map((t) => stamp(t) as unknown as Transaction);
  await putManyWithOutbox(getDb(), STORE.transactions, stamped, (item) => (item as Transaction).updatedAt);
  notifyAfterDataChange(); // T4.2
  return stamped;
}

/** Мягкое удаление операции (tombstone). */
export async function deleteTransaction(id: string): Promise<void> {
  const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
  if (!existing) return;
  const tombstoneTx = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.transactions, tombstoneTx, tombstoneTx.id, tombstoneTx.updatedAt);
  notifyAfterDataChange(); // T4.2: пересчёт порогов после удаления
}

/** Отмена мягкого удаления (Undo свайпа, T1.6.3). */
export async function restoreTransaction(id: string): Promise<void> {
  const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
  if (!existing) return;
  const restoredTx = stamp({ ...existing }, false);
  await putWithOutbox(getDb(), STORE.transactions, restoredTx, restoredTx.id, restoredTx.updatedAt);
  notifyAfterDataChange(); // T4.2: пересчёт порогов после Undo
}

/** Дублирование операции на сегодня (свайп вправо, T1.6.3). */
export async function duplicateTransactionToday(id: string): Promise<Transaction> {
  const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
  if (!existing) throw new Error("Операция не найдена");
  // v2.1.2 (P2): сохранённый курс операции прокидывается ТОЛЬКО при той же
  // базовой валюте. После смены базы (baseCurrencyCode ≠ текущей) старый
  // exchangeRateToBase превращал дубликат в операцию с курсом ПРОШЛОЙ базы
  // (например USD→RUB 90 при новой базе EUR) — saveTransaction пересчитает
  // актуальный курс по текущим ExchangeRate.
  const staleBase = existing.baseCurrencyCode !== requireCtx().baseCurrency;
  return saveTransaction(
    {
      type: existing.type,
      amountMinor: existing.amountMinor,
      currency: existing.currency,
      accountId: existing.accountId,
      toAccountId: existing.toAccountId,
      toAmountMinor: existing.toAmountMinor,
      feeMinor: existing.feeMinor,
      categoryId: existing.categoryId,
      date: localTodayIso(), // v1.5.1: локальный день (UTC давал «вчера» до 10:00 Владивостока)
      description: existing.description,
      tagIds: existing.tagIds,
      exchangeRateToBase: staleBase ? undefined : existing.exchangeRateToBase,
    },
  );
}

// ---------------------------------------------------------------------------
// Балансы (целые минорные единицы; формула T1.1.3 — domain/balance.ts)
// ---------------------------------------------------------------------------

export function accountBalance(
  account: Pick<Account, "id" | "initialBalanceMinor">,
  txs: Transaction[],
): number {
  return domainAccountBalance(account, txs);
}

/**
 * Балансы по ГОТОВОМУ списку операций (без чтения БД). B0.2: вкладки,
 * уже держащие снимок (loadTxSnapshot), не делают повторный getAll.
 */
export function balancesFromTransactions(
  accounts: Account[],
  txs: readonly Transaction[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const a of accounts) map.set(a.id, accountBalance(a, txs as Transaction[]));
  return map;
}

export async function balancesForAccounts(accounts: Account[], snapshot?: TxSnapshot): Promise<Map<string, number>> {
  const snap = snapshot ?? (await loadTxSnapshot());
  return balancesFromTransactions(accounts, snap.all);
}

// ---------------------------------------------------------------------------
// Templates (локальные, из v1.4.0)
// ---------------------------------------------------------------------------

export async function listTemplates(): Promise<Template[]> {
  const items = await getAll<Template>(getDb(), STORE.templates);
  return items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

export async function saveTemplate(input: Partial<Template> & {
  type: Template["type"];
  amountMinor: number;
  currency: string;
}): Promise<Template> {
  const existing = input.id ? await getOne<Template>(getDb(), STORE.templates, input.id) : undefined;
  const template: Template = {
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    accountId: input.accountId ?? existing?.accountId ?? "",
    toAccountId: input.type === "transfer" ? input.toAccountId ?? null : null,
    categoryId: input.type === "transfer" ? null : input.categoryId ?? existing?.categoryId ?? null,
    description: input.description ?? existing?.description ?? "",
    createdAt: existing?.createdAt ?? nowUtc(),
    updatedAt: nowUtc(),
  };
  await putOne(getDb(), STORE.templates, template);
  return template;
}

export async function deleteTemplate(id: string): Promise<void> {
  await deleteKey(getDb(), STORE.templates, id);
}

// ---------------------------------------------------------------------------
// Recurring rules
// ---------------------------------------------------------------------------

export async function listRecurringRules(activeOnly = false): Promise<RecurringRule[]> {
  const items = await getAll<RecurringRule>(getDb(), STORE.recurringRules);
  const active = items.filter((r) => !r.deletedAt);
  const filtered = activeOnly ? active.filter((r) => !r.isPaused) : active;
  return filtered.sort((a, b) => (a.startDate < b.startDate ? -1 : 1));
}

export async function saveRecurringRule(input: Partial<RecurringRule> & { id?: string }): Promise<RecurringRule> {
  const existing = input.id
    ? await getOne<RecurringRule>(getDb(), STORE.recurringRules, input.id)
    : undefined;
  const rule: RecurringRule = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    // v1.5.1 (P0): частичное обновление ({ id, isPaused }, { id, skippedDates },
    // { id, lastAppliedDate }) обязано СОХРАНЯТЬ interval и endDate существующей
    // записи: раньше interval молча сбрасывался в 1, а endDate — в null
    // («каждые 3 месяца» превращалось в «каждый месяц», дата окончания
    // исчезала). Явная передача endDate: null по-прежнему очищает дату.
    interval: input.interval ?? existing?.interval ?? 1,
    daysOfWeek: input.daysOfWeek ?? existing?.daysOfWeek ?? null,
    dayOfMonth: input.dayOfMonth ?? existing?.dayOfMonth ?? null,
    endDate: input.endDate !== undefined ? input.endDate : (existing?.endDate ?? null),
    lastAppliedDate: input.lastAppliedDate ?? existing?.lastAppliedDate ?? null,
    skippedDates: input.skippedDates ?? existing?.skippedDates ?? [],
    isPaused: input.isPaused ?? existing?.isPaused ?? false,
  } as RecurringRule) as RecurringRule;
  const savedRule = stamp(rule) as unknown as RecurringRule;
  await putWithOutbox(getDb(), STORE.recurringRules, savedRule, savedRule.id, savedRule.updatedAt);
  notifyAfterDataChange(); // v2.1.2 (P2): ReminderState/виджет сразу
  return savedRule;
}

export async function deleteRecurringRule(id: string): Promise<void> {
  const existing = await getOne<RecurringRule>(getDb(), STORE.recurringRules, id);
  if (!existing) return;
  const tombstoneRule = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.recurringRules, tombstoneRule, tombstoneRule.id, tombstoneRule.updatedAt);
  notifyAfterDataChange(); // v2.1.2 (P2): ReminderState/виджет сразу
}

/** Ближайшая будущая дата платежа правила (после today, с учётом skippedDates). */
export async function nextRecurringDate(rule: RecurringRule, today: string): Promise<string | null> {
  const { nextOccurrence } = await import("@/domain/recurrence");
  let cursor = rule.lastAppliedDate
    ? nextOccurrence(rule, rule.lastAppliedDate)
    : rule.startDate;
  let guard = 0;
  while (cursor <= today && guard < 2000) {
    cursor = nextOccurrence(rule, cursor);
    guard++;
  }
  // v2.1.2 (P2): guard исчерпан (2000 шагов), а cursor всё ещё в прошлом —
  // раньше возвращалась ПРОШЛАЯ дата («след.: …» в прошлом, а «Применить
  // сейчас» создавал операцию задним числом). Как в notifications.ts:69 —
  // null (правило пропускается).
  if (cursor <= today) return null;
  if (rule.endDate && cursor > rule.endDate) return null;
  // Пропущенные вручную даты не считаются «ближайшим платежом».
  while (rule.skippedDates.includes(cursor) && guard < 2000) {
    cursor = nextOccurrence(rule, cursor);
    guard++;
    if (rule.endDate && cursor > rule.endDate) return null;
  }
  // v2.1.2 (P2): защита после цикла пропусков (cursor мог остаться в прошлом,
  // если skippedDates упёрлись в лимит guard).
  if (cursor <= today) return null;
  return cursor;
}

/** «Пропустить ближайший платёж» (T1.4.3): добавляет дату в skippedDates. */
export async function skipNextRecurring(ruleId: string, today: string): Promise<string | null> {
  const rule = (await getOne<RecurringRule>(getDb(), STORE.recurringRules, ruleId)) ?? null;
  if (!rule) return null;
  const date = await nextRecurringDate(rule, today);
  if (!date) return null;
  await saveRecurringRule({ id: rule.id, skippedDates: [...new Set([...rule.skippedDates, date])] });
  return date;
}

/** «Применить сейчас» (T1.4.3): создаёт операцию ближайшего платежа. */
export async function applyRecurringNow(ruleId: string, today: string): Promise<Transaction | null> {
  const rule = (await getOne<RecurringRule>(getDb(), STORE.recurringRules, ruleId)) ?? null;
  if (!rule) return null;
  const date = await nextRecurringDate(rule, today);
  if (!date) return null;
  const id = recurringTxId(rule.id, date);
  const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
  if (existing && !existing.deletedAt) return existing;
  const tx = await saveTransaction(
    {
      type: rule.type,
      amountMinor: rule.amountMinor,
      currency: rule.currency,
      accountId: rule.accountId,
      toAccountId: rule.type === "transfer" ? rule.toAccountId : null,
      categoryId: rule.categoryId,
      date,
      description: rule.description,
      tagIds: rule.tagIds,
      recurringRuleId: rule.id,
    },
    existing && existing.deletedAt ? undefined : id,
  );
  if (!existing || existing.deletedAt) {
    await saveRecurringRule({ id: rule.id, lastAppliedDate: date });
  }
  return tx;
}

// ---------------------------------------------------------------------------
// Повторяющиеся: обработка наступивших дат (идемпотентно, детерминированные ID)
// ---------------------------------------------------------------------------

export interface DueRecurring {
  rule: RecurringRule;
  dates: string[];
}

/**
 * Сбор пропущенных дат по активным правилам до today (без создания).
 * Используется для подтверждения > 100 срабатываний (T1.4.4).
 */
export async function collectDueRecurring(today: string, capPerRule = 200): Promise<DueRecurring[]> {
  const { dueDates } = await import("@/domain/recurrence");
  const { getOne } = await import("./db");
  const rules = await listRecurringRules(true);
  const out: DueRecurring[] = [];
  for (const rule of rules) {
    const dates = dueDates(rule, today, capPerRule);
    // Отфильтровываем даты, для которых запись УЖЕ существует — ЛЮБАЯ:
    // и живая, и tombstone (v2.1.2, P1 ревью v2.1.1: раньше tombstone
    // отфильтровывался, а живой автоплатёж считался «несозданным», и при
    // >100 накопленных дат всплывало ложное подтверждение; applyDueRecurring
    // и так не пересоздаёт существующую запись — см. дедуп ниже).
    const pending: string[] = [];
    for (const date of dates) {
      const existing = await getOne<Transaction>(getDb(), STORE.transactions, recurringTxId(rule.id, date));
      if (!existing) pending.push(date);
    }
    if (pending.length > 0) out.push({ rule, dates: pending });
  }
  return out;
}

/**
 * Создание операций по собранным датам. ID: `rec:<ruleId>:<date>` —
 * повторный запуск/параллельные устройства не создают дубликаты.
 */
export async function applyDueRecurring(due: DueRecurring[], cap = 200): Promise<number> {
  let created = 0;
  for (const { rule, dates } of due) {
    let lastApplied: string | null = rule.lastAppliedDate;
    for (const date of dates) {
      if (created >= cap) return created;
      const id = recurringTxId(rule.id, date);
      const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
      if (existing) {
        // v1.5.1: дата уже обработана — включая tombstone. Раньше для
        // tombstone в saveTransaction передавался undefined вместо id и
        // создавалась запись с НОВЫМ UUID — обход дедупа детерминированных
        // ID (rec:<ruleId>:<date>): удалённый автоплатёж «воскресал» при
        // прямом вызове. collectDueRecurring tombstones отфильтровывает;
        // здесь тоже не пересоздаём.
        lastApplied = date;
        continue;
      }
      await saveTransaction(
        {
          type: rule.type,
          amountMinor: rule.amountMinor,
          currency: rule.currency,
          accountId: rule.accountId,
          toAccountId: rule.type === "transfer" ? rule.toAccountId : null,
          toAmountMinor: rule.type === "transfer" ? null : null,
          categoryId: rule.categoryId,
          date,
          description: rule.description,
          tagIds: rule.tagIds,
          recurringRuleId: rule.id,
        },
        id,
      );
      lastApplied = date;
      created++;
    }
    if (lastApplied && lastApplied !== rule.lastAppliedDate) {
      await saveRecurringRule({ id: rule.id, lastAppliedDate: lastApplied });
    }
  }
  return created;
}

/** Обёртка совместимости (v1.4.0-семантика): собрать и применить молча, кап 200. */
export async function processDueRecurring(todayOverride?: string): Promise<number> {
  const { todayIso } = await import("@/domain/recurrence");
  const today = todayOverride ?? todayIso();
  const due = await collectDueRecurring(today);
  if (due.length === 0) return 0;
  return applyDueRecurring(due);
}

// ---------------------------------------------------------------------------
// Budgets (T1.5: расчётный период от зарплаты, blockировок прошлых периодов)
// ---------------------------------------------------------------------------

/** Текущий monthKey расчётного периода (по FamilySettings.budgetPeriodStartDay). */
export async function currentBudgetMonthKey(): Promise<string> {
  const { getBudgetPeriod } = await import("@/domain/budgets");
  const { todayIso } = await import("@/domain/format");
  const fs = await loadFamilySettingsRaw();
  return getBudgetPeriod(todayIso(), fs.budgetPeriodStartDay).monthKey;
}

async function loadFamilySettingsRaw(): Promise<FamilySettings> {
  const { loadFamilySettings } = await import("./db");
  return loadFamilySettings(getDb());
}

export async function budgetsForMonth(monthKey: string): Promise<Budget[]> {
  const db = getDb();
  const tx = db.transaction(STORE.budgets, "readonly");
  const idx = tx.objectStore(STORE.budgets).index("by-month");
  const items = await new Promise<Budget[]>((resolve, reject) => {
    const r = idx.getAll(IDBKeyRange.only(monthKey));
    r.onsuccess = () => resolve(r.result as Budget[]);
    r.onerror = () => reject(r.error);
  });
  return items.filter((b) => !b.deletedAt);
}

export interface UpsertBudgetOpts {
  currency?: string;
  rolloverEnabled?: boolean;
  periodStartDay?: number;
}

/** Лимит бюджета за период; amountMinor null/<=0 — удаление бюджета. */
export async function upsertBudget(
  categoryId: string,
  monthKey: string,
  amountMinor: number | null,
  opts: UpsertBudgetOpts = {},
): Promise<void> {
  const db = getDb();
  const all = await getAll<Budget>(db, STORE.budgets);
  const c = requireCtx();
  const existing = all.find(
    (b) => b.categoryId === categoryId && b.monthKey === monthKey && !b.deletedAt,
  );
  // T1.5.2: прошлые закрытые периоды не редактируются.
  const currentMonthKey = await currentBudgetMonthKey();
  const { isPeriodLocked } = await import("@/domain/budgets");
  if (existing?.isLocked || isPeriodLocked(monthKey, currentMonthKey)) {
    throw new Error("Период закрыт — прошлые бюджеты не редактируются");
  }
  const fs = await loadFamilySettingsRaw();
  if (amountMinor == null || amountMinor <= 0) {
    // v1.5.1: tombstone вместо жёсткого удаления (подготовка к синку
    // Этапа 2 — удалённый лимит уходит в sync как deletedAt-запись;
    // budgetsForMonth/listTransactions tombstones не показывают).
    if (existing) {
      const tombstoneBudget = stamp(existing, true);
      await putWithOutbox(db, STORE.budgets, tombstoneBudget, tombstoneBudget.id, tombstoneBudget.updatedAt);
    }
    return;
  }
  const budget: Budget = stamp({
    ...(existing ?? {}),
    id: existing?.id ?? uuid(),
    categoryId,
    amountMinor,
    currency: opts.currency ?? existing?.currency ?? c.baseCurrency,
    periodStartDay: opts.periodStartDay ?? existing?.periodStartDay ?? fs.budgetPeriodStartDay,
    monthKey,
    rolloverEnabled: opts.rolloverEnabled ?? existing?.rolloverEnabled ?? false,
    isLocked: false,
  } as Budget) as Budget;
  const savedBudget = stamp(budget) as unknown as Budget;
  await putWithOutbox(db, STORE.budgets, savedBudget, savedBudget.id, savedBudget.updatedAt);
  notifyAfterDataChange(); // T4.2: пересчёт порогов после смены лимита
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function saveFamilySettings(patch: Partial<FamilySettings>): Promise<FamilySettings> {
  const { loadFamilySettings } = await import("./db");
  const fs = await loadFamilySettings(getDb());
  const updated = stamp({ ...fs, ...patch, id: "family_settings" as const }) as FamilySettings;
  await putWithOutbox(getDb(), STORE.familySettings, updated, updated.id, updated.updatedAt);
  // v2.1.2 (P2): смена настроек семьи (день зарплаты, базовая валюта) сразу
  // перестраивает виджет/напоминания — раньше ждали ближайший sync.
  notifyAfterDataChange();
  if (patch.baseCurrency) {
    ctx = ctx ? { ...ctx, baseCurrency: patch.baseCurrency } : ctx;
  }
  return updated;
}

export async function saveLocalSettings(patch: Partial<LocalDeviceSettings>): Promise<LocalDeviceSettings> {
  const { loadLocalSettings } = await import("./db");
  const local = await loadLocalSettings(getDb());
  const updated = { ...local, ...patch };
  await putOne(getDb(), STORE.localSettings, updated);
  return updated;
}

/** Автоподстановка счёта по типу операции (T1.3.2). */
export async function saveLastUsedAccount(
  type: "income" | "expense" | "transfer",
  accountId: string,
): Promise<void> {
  const { loadLocalSettings } = await import("./db");
  const local = await loadLocalSettings(getDb());
  await putOne(getDb(), STORE.localSettings, {
    ...local,
    lastUsedAccountByType: { ...local.lastUsedAccountByType, [type]: accountId },
  });
}

// ---------------------------------------------------------------------------
// Members и Devices (T2.4/T2.6): профили участников и устройства семьи
// ---------------------------------------------------------------------------

export async function listMembers(): Promise<Member[]> {
  const all = await getAll<Member>(getDb(), STORE.members);
  return all.filter((m) => !m.deletedAt).sort((a, b) => a.name.localeCompare(b.name));
}

export async function saveMember(input: Partial<Member> & { id?: string }): Promise<Member> {
  const existing = input.id ? await getOne<Member>(getDb(), STORE.members, input.id) : undefined;
  const member = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    name: (input.name ?? existing?.name ?? "").trim() || "Участник",
    color: input.color ?? existing?.color ?? "#0EA5E9",
    avatarInitial: (input.avatarInitial ?? existing?.avatarInitial ?? "?").slice(0, 1).toUpperCase(),
  } as Member) as Member;
  await putWithOutbox(getDb(), STORE.members, member, member.id, member.updatedAt);
  return member;
}

/**
 * v2.0.0 (B0.1): удаление ЛИШНЕГО участника (дубль «Я» после QR-подключения)
 * — мягкий tombstone в sync. Защита:
 *  - нельзя удалить СВОЙ текущий профиль (LocalDeviceSettings.currentMemberId);
 *  - нельзя удалить ПОСЛЕДНЕГО активного участника семьи;
 *  - нельзя удалить участника, на которого привязано АКТИВНОЕ устройство
 *    (Device.memberId === id, !deletedAt, !isRevoked) — сначала отключите
 *    устройство или переведите его на другой профиль.
 */
export async function deleteMember(id: string): Promise<void> {
  const db = getDb();
  const existing = await getOne<Member>(db, STORE.members, id);
  if (!existing || existing.deletedAt) return;
  if (ctx && id === ctx.authorId) {
    throw new Error("Нельзя удалить текущий профиль этого устройства — сначала выберите другой");
  }
  const [members, devices] = await Promise.all([
    getAll<Member>(db, STORE.members),
    getAll<Device>(db, STORE.devices),
  ]);
  const activeMembers = members.filter((m) => !m.deletedAt);
  if (activeMembers.length <= 1) {
    throw new Error("Нельзя удалить последнего участника семьи");
  }
  const boundDevice = devices.find((d) => d.memberId === id && !d.deletedAt && !d.isRevoked);
  if (boundDevice) {
    throw new Error(`На участнике «${existing.name}» есть активное устройство «${boundDevice.label}» — отключите его или переведите на другой профиль`);
  }
  const tombstone = stamp(existing, true);
  await putWithOutbox(db, STORE.members, tombstone, tombstone.id, tombstone.updatedAt);
}

export async function listDevices(): Promise<Device[]> {
  const all = await getAll<Device>(getDb(), STORE.devices);
  return all.filter((d) => !d.deletedAt);
}

export async function saveDevice(input: Partial<Device> & { id?: string }): Promise<Device> {
  const existing = input.id ? await getOne<Device>(getDb(), STORE.devices, input.id) : undefined;
  const device = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    memberId: input.memberId ?? existing?.memberId ?? requireCtx().authorId,
    label: (input.label ?? existing?.label ?? "Устройство").trim() || "Устройство",
    platform: input.platform ?? existing?.platform ?? "web",
    lastSeenAt: input.lastSeenAt ?? existing?.lastSeenAt ?? nowUtc(),
    isRevoked: input.isRevoked ?? existing?.isRevoked ?? false,
  } as Device) as Device;
  await putWithOutbox(getDb(), STORE.devices, device, device.id, device.updatedAt);
  return device;
}

/** «Отключить устройство» (T2.6): isRevoked = true, из кворума компактации исключено. */
export async function revokeDevice(id: string): Promise<void> {
  const existing = await getOne<Device>(getDb(), STORE.devices, id);
  if (!existing) return;
  const revoked = stamp({ ...existing, isRevoked: true }) as Device;
  await putWithOutbox(getDb(), STORE.devices, revoked, revoked.id, revoked.updatedAt);
}

// ---------------------------------------------------------------------------
// Goals (T3.4): финансовые цели (копилки). Все мутации — в sync_outbox.
// ---------------------------------------------------------------------------

export async function listGoals(): Promise<Goal[]> {
  const items = await getAll<Goal>(getDb(), STORE.goals);
  return items.filter((g) => !g.deletedAt);
}

export async function saveGoal(input: Partial<Goal> & { id?: string }): Promise<Goal> {
  const existing = input.id ? await getOne<Goal>(getDb(), STORE.goals, input.id) : undefined;
  const goal = stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? uuid(),
    name: (input.name ?? existing?.name ?? "").trim() || "Цель",
    targetMinor: input.targetMinor ?? existing?.targetMinor ?? 0,
    currency: input.currency ?? existing?.currency ?? requireCtx().baseCurrency,
    linkedAccountId: input.linkedAccountId ?? existing?.linkedAccountId ?? "",
    // Явная передача targetDate: null очищает дату (как endDate у правил).
    targetDate: input.targetDate !== undefined ? input.targetDate : (existing?.targetDate ?? null),
    icon: input.icon ?? existing?.icon ?? "🎯",
    color: input.color ?? existing?.color ?? "#2E7D32",
    isCompleted: input.isCompleted ?? existing?.isCompleted ?? false,
  } as Goal) as Goal;
  const savedGoal = stamp(goal) as unknown as Goal;
  await putWithOutbox(getDb(), STORE.goals, savedGoal, savedGoal.id, savedGoal.updatedAt);
  return savedGoal;
}

/** Мягкое удаление цели (tombstone); счёт и операции не затрагиваются. */
export async function deleteGoal(id: string): Promise<void> {
  const existing = await getOne<Goal>(getDb(), STORE.goals, id);
  if (!existing) return;
  const tombstoneGoal = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.goals, tombstoneGoal, tombstoneGoal.id, tombstoneGoal.updatedAt);
}

// ---------------------------------------------------------------------------
// Debts (T3.5): долги и займы. Движения — DebtPayment (+ Transaction при
// привязке к счёту) АТОМАРНО: одна IndexedDB-транзакция на [debts,
// debt_payments, transactions, sync_outbox].
// ---------------------------------------------------------------------------

export async function listDebts(): Promise<Debt[]> {
  const items = await getAll<Debt>(getDb(), STORE.debts);
  return items.filter((d) => !d.deletedAt);
}

export async function listDebtPayments(debtId?: string): Promise<DebtPayment[]> {
  const items = await getAll<DebtPayment>(getDb(), STORE.debtPayments);
  const active = items.filter((p) => !p.deletedAt);
  return debtId ? active.filter((p) => p.debtId === debtId) : active;
}

export interface DebtInput {
  direction: Debt["direction"];
  counterparty: string;
  principalMinor: number;
  currency: string;
  accountId: string | null;
  dueDate?: string | null;
  description?: string;
}

function debtEntity(existing: Debt | undefined, input: Partial<DebtInput> & { id?: string }): Debt {
  return stamp({
    ...(existing ?? {}),
    ...input,
    id: input.id ?? existing?.id ?? uuid(),
    direction: input.direction ?? existing?.direction ?? "i_owe",
    counterparty: (input.counterparty ?? existing?.counterparty ?? "").trim() || "Контрагент",
    principalMinor: input.principalMinor ?? existing?.principalMinor ?? 0,
    currency: input.currency ?? existing?.currency ?? requireCtx().baseCurrency,
    accountId: input.accountId !== undefined ? input.accountId : (existing?.accountId ?? null),
    dueDate: input.dueDate !== undefined ? input.dueDate : (existing?.dueDate ?? null),
    description: input.description ?? existing?.description ?? "",
    isClosed: existing?.isClosed ?? false,
  } as Debt) as Debt;
}

/**
 * Создание/правка долга. Опционально — стартовая Transaction (debtAction
 * "open") для долгов, привязанных к счёту (устные/наличные долгов
 * ТРАНЗАКЦИЮ НЕ СОЗДАЮТ — Transaction.accountId всегда string!).
 * Долг + операция + outbox — в одной транзакции.
 */
export async function saveDebt(
  input: Partial<DebtInput> & { id?: string },
  opts: { createOpenTx?: boolean } = {},
): Promise<{ debt: Debt; tx: Transaction | null }> {
  const existing = input.id ? await getOne<Debt>(getDb(), STORE.debts, input.id) : undefined;
  const debt = debtEntity(existing, input);
  let tx: Transaction | null = null;
  const entries: MultiStoreEntry[] = [];
  const wantOpenTx = (opts.createOpenTx ?? false) && debt.accountId !== null && !existing;
  if (wantOpenTx && debt.accountId) {
    const account = await getOne<Account>(getDb(), STORE.accounts, debt.accountId);
    // v2.1.2 (P2): мягко удалённый счёт (tombstone) — тоже отказ, иначе операция
    // «открытие долга» создавалась на удалённом счёте.
    if (!account || account.deletedAt) throw new Error("Счёт долга не найден или удалён");
    const amountMinor = await convertCurrency(debt.principalMinor, debt.currency, account.currency);
    if (amountMinor === null) {
      throw new Error(`Нет курса ${debt.currency} → ${account.currency}: задайте его в Настройках → Валюты`);
    }
    const baseCurrencyCode = requireCtx().baseCurrency;
    const exchangeRateToBase = await resolveExchangeRate(account.currency, baseCurrencyCode);
    const openTx: Transaction = stamp({
      type: debt.direction === "i_owe" ? "income" : "expense",
      amountMinor,
      currency: account.currency,
      baseCurrencyCode,
      exchangeRateToBase,
      accountId: account.id,
      toAccountId: null,
      toAmountMinor: null,
      feeMinor: 0,
      categoryId: null,
      date: localTodayIso(),
      description: `Долг: ${debt.counterparty}${debt.description ? ` — ${debt.description}` : ""}`,
      tagIds: [],
      recurringRuleId: null,
      debtId: debt.id,
      debtAction: "open",
      importBatchId: null,
      createdAt: nowUtc(),
      receiptId: null,
      id: uuid(),
    } as unknown as Transaction);
    tx = stamp(openTx) as unknown as Transaction;
    entries.push({ store: STORE.transactions, item: tx, entityId: tx.id, updatedAt: tx.updatedAt });
  }
  const savedDebt = stamp(debt) as unknown as Debt;
  entries.push({ store: STORE.debts, item: savedDebt, entityId: savedDebt.id, updatedAt: savedDebt.updatedAt });
  await putMultiWithOutbox(getDb(), entries);
  notifyAfterDataChange(); // v2.1.2 (P2): виджет/напоминания сразу
  return { debt: savedDebt, tx };
}

/** Мягкое удаление долга (tombstone); платежи и операции сохраняются. */
export async function deleteDebt(id: string): Promise<void> {
  const existing = await getOne<Debt>(getDb(), STORE.debts, id);
  if (!existing) return;
  const tombstoneDebt = stamp(existing, true);
  await putWithOutbox(getDb(), STORE.debts, tombstoneDebt, tombstoneDebt.id, tombstoneDebt.updatedAt);
}

/** Сумма в целевой валюте счёта; null — курса нет. */
async function convertCurrency(amountMinor: number, from: string, to: string): Promise<number | null> {
  if (from === to) return amountMinor;
  // v1.8.1: tombstones исключены — удалённый ручной курс сразу перестаёт выбираться.
  const rates = (await getAll<ExchangeRate>(getDb(), STORE.exchangeRates)).filter((r) => !r.deletedAt);
  const rate = pickRate(rates.map(toRateLike), from, to);
  if (rate === null || !Number.isFinite(rate) || rate <= 0) return null;
  return Math.round(amountMinor * rate);
}

export interface DebtPaymentInput {
  debtId: string;
  kind: DebtPayment["kind"];
  amountMinor: number;
  date: string;
  note?: string;
}

/**
 * Движение по долгу (T3.5): погашение (repayment) или увеличение (increase).
 *  - долг со счётом (accountId !== null): DebtPayment + связанная Transaction
 *    (debtAction "repayment"|"adjustment", linkedTxId = tx.id) + авто-закрытие
 *    Debt.isClosed — ВСЁ в одной транзакции IndexedDB с outbox-указателями;
 *  - устный долг (accountId === null): только DebtPayment (linkedTxId = null).
 */
export async function saveDebtPayment(input: DebtPaymentInput): Promise<{ payment: DebtPayment; debt: Debt; tx: Transaction | null }> {
  const debt = await getOne<Debt>(getDb(), STORE.debts, input.debtId);
  if (!debt || debt.deletedAt) throw new Error("Долг не найден");
  if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error("Сумма должна быть положительным целым числом");
  }
  const payments = await listDebtPayments(debt.id);
  const payment = stamp({
    id: uuid(),
    debtId: debt.id,
    kind: input.kind,
    amountMinor: input.amountMinor,
    date: input.date,
    note: input.note ?? "",
    linkedTxId: null,
  } as DebtPayment) as DebtPayment;

  const entries: MultiStoreEntry[] = [];
  let tx: Transaction | null = null;

  if (debt.accountId !== null) {
    const account = await getOne<Account>(getDb(), STORE.accounts, debt.accountId);
    // v2.1.2 (P2): мягко удалённый счёт (tombstone) — тоже отказ.
    if (!account || account.deletedAt) throw new Error("Счёт долга не найден или удалён");
    const amountMinor = await convertCurrency(input.amountMinor, debt.currency, account.currency);
    if (amountMinor === null) {
      throw new Error(`Нет курса ${debt.currency} → ${account.currency}: задайте его в Настройках → Валюты`);
    }
    const baseCurrencyCode = requireCtx().baseCurrency;
    const exchangeRateToBase = await resolveExchangeRate(account.currency, baseCurrencyCode);
    tx = stamp({
      type: debtTxType(debt.direction, input.kind),
      amountMinor,
      currency: account.currency,
      baseCurrencyCode,
      exchangeRateToBase,
      accountId: account.id,
      toAccountId: null,
      toAmountMinor: null,
      feeMinor: 0,
      categoryId: null,
      date: input.date,
      description:
        input.kind === "repayment"
          ? `${debt.direction === "i_owe" ? "Возврат долга" : "Возврат мне"}: ${debt.counterparty}${input.note ? ` — ${input.note}` : ""}`
          : `${debt.direction === "i_owe" ? "Долг увеличен" : "Одолжено"}: ${debt.counterparty}${input.note ? ` — ${input.note}` : ""}`,
      tagIds: [],
      recurringRuleId: null,
      debtId: debt.id,
      debtAction: debtActionFor(input.kind),
      importBatchId: null,
      createdAt: nowUtc(),
      receiptId: null,
      id: uuid(),
    } as unknown as Transaction);
    payment.linkedTxId = tx.id;
    entries.push({ store: STORE.transactions, item: tx, entityId: tx.id, updatedAt: tx.updatedAt });
  }

  const remaining = debtRemaining(debt, [...payments, payment]);
  const updatedDebt = stamp({ ...debt, isClosed: isDebtClosed(remaining) }) as Debt;
  const savedPayment = stamp(payment) as unknown as DebtPayment;
  entries.push({ store: STORE.debtPayments, item: savedPayment, entityId: savedPayment.id, updatedAt: savedPayment.updatedAt });
  entries.push({ store: STORE.debts, item: updatedDebt, entityId: updatedDebt.id, updatedAt: updatedDebt.updatedAt });
  await putMultiWithOutbox(getDb(), entries);
  notifyAfterDataChange(); // v2.1.2 (P2): виджет/напоминания сразу
  return { payment: savedPayment, debt: updatedDebt, tx };
}

// ---------------------------------------------------------------------------
// ExchangeRates (T3.6): ручные курсы синхронизируются (source: "manual"),
// авто-курсы — локальный кэш устройства (source: "auto", БЕЗ outbox).
// ---------------------------------------------------------------------------

/**
 * Активные курсы (v1.8.1: tombstones исключены — удалённый ручной курс сразу
 * перестаёт выбираться pickRate даже в офлайне).
 */
export async function listExchangeRates(): Promise<ExchangeRate[]> {
  return (await getAll<ExchangeRate>(getDb(), STORE.exchangeRates)).filter((r) => !r.deletedAt);
}

/**
 * ВСЕ id операций, включая tombstones (v1.8.1, P1.4): нужен прогнозу
 * (plannedOccurrences/buildMonthGrid), чтобы удалённый автоплатёж с
 * детерминированным id rec:<ruleId>:<date> не «воскресал» в прогнозе.
 * B0.2: берётся из того же единственного чтения (кэш снимка).
 */
export async function listAllTransactionIds(snapshot?: TxSnapshot): Promise<Set<string>> {
  const snap = snapshot ?? (await loadTxSnapshot());
  return snap.allIds;
}

/** Ручной курс: детерминированный id "rate:FROM_TO", source "manual", в sync. */
export async function saveManualRate(from: string, to: string, rate: number): Promise<ExchangeRate> {
  const FROM = from.toUpperCase();
  const TO = to.toUpperCase();
  if (FROM === TO) throw new Error("Одинаковые валюты — курс 1, настройка не требуется");
  if (!Number.isFinite(rate) || rate <= 0) throw new Error("Курс должен быть положительным числом");
  const existing = await getOne<ExchangeRate>(getDb(), STORE.exchangeRates, exchangeRateId(FROM, TO));
  const saved = stamp({
    ...(existing ?? {}),
    id: exchangeRateId(FROM, TO),
    fromCurrency: FROM,
    toCurrency: TO,
    rate,
    source: "manual",
  } as ExchangeRate) as ExchangeRate;
  await putWithOutbox(getDb(), STORE.exchangeRates, saved, saved.id, saved.updatedAt);
  notifyAfterDataChange(); // v2.1.2 (P2): виджет/напоминания сразу
  return saved;
}

/**
 * «Сбросить в авто» (T3.6.2): tombstone ручного курса (уходит в sync — на
 * других устройствах ручной курс тоже снимется) + авто-курсы обновляются
 * локально (без sync). v1.8.1: авто-курсы хранятся под ОТДЕЛЬНЫМ id
 * rate:auto:FROM_TO, поэтому локальный авто-курс больше НЕ перезаписывает
 * tombstone ручного (id rate:FROM_TO) — tombstone гарантированно доходит
 * до других устройств через batch (isSyncableEntity пропускает source
 * === "manual", включая tombstones).
 */
export async function resetRateToAuto(from: string, to: string): Promise<void> {
  const id = exchangeRateId(from.toUpperCase(), to.toUpperCase());
  const existing = await getOne<ExchangeRate>(getDb(), STORE.exchangeRates, id);
  if (existing && existing.source === "manual" && !existing.deletedAt) {
    const tombstoneRate = stamp(existing, true);
    await putWithOutbox(getDb(), STORE.exchangeRates, tombstoneRate, tombstoneRate.id, tombstoneRate.updatedAt);
  }
  await updateAutoRates();
  notifyAfterDataChange(); // v2.1.2 (P2): виджет/напоминания сразу
}

/**
 * Сохранение АВТО-курсов: ЛОКАЛЬНЫЙ КЭШ — putMany БЕЗ sync_outbox
 * (фильтр isSyncableEntity всё равно пропускает только manual, но и в outbox
 * авто-курсы попадать не должны — ТЗ T3.6.1). v1.8.1: авто-курсы пишутся
 * под отдельным id rate:auto:FROM_TO и НЕ конфликтуют с ручными курсами
 * (id rate:FROM_TO): приоритет manual > auto выбирает pickRate() в момент
 * конвертации, tombstone ручного курса при сбросе не перезаписывается.
 */
export async function saveAutoRates(rates: Array<{ from: string; to: string; rate: number }>): Promise<number> {
  const all = await getAll<ExchangeRate>(getDb(), STORE.exchangeRates);
  const now = nowUtc();
  const items: ExchangeRate[] = [];
  for (const r of rates) {
    if (!Number.isFinite(r.rate) || r.rate <= 0) continue;
    const FROM = r.from.toUpperCase();
    const TO = r.to.toUpperCase();
    if (FROM === TO) continue; // RUB→RUB и т.п. — курс 1, запись не нужна
    const id = autoExchangeRateId(FROM, TO);
    const existing = all.find((x) => x.id === id);
    items.push(
      stamp({
        ...(existing ?? {}),
        id,
        fromCurrency: FROM,
        toCurrency: TO,
        rate: r.rate,
        source: "auto",
        deletedAt: null,
        updatedAt: now,
        deviceId: requireCtx().deviceId,
        authorId: requireCtx().authorId,
      } as ExchangeRate) as ExchangeRate,
    );
  }
  if (items.length > 0) await putMany(getDb(), STORE.exchangeRates, items);
  return items.length;
}

/** Автообновление курсов ЦБ РФ (fetch → при CORS нативный мост с allowlist). */
export async function updateAutoRates(): Promise<RateFetchResult> {
  const { getBridge } = await import("@/domain/bridge");
  const baseCurrency = requireCtx().baseCurrency;
  return refreshAutoRatesFromCbr(baseCurrency, (rates) => saveAutoRates(rates).then(() => undefined), getBridge());
}

/**
 * Пересчёт лимитов ТЕКУЩЕГО периода при смене базовой валюты (T3.6.3):
 * amountMinor конвертируется по курсу, currency = новая база. v1.8.1:
 * затрагиваются ТОЛЬКО бюджеты с !isLocked В СТАРОЙ валюте (isLocked —
 * прошлые закрытые периоды; лимиты в других валютах не трогаются).
 */
export async function recalcCurrentPeriodBudgets(oldCurrency: string, newCurrency: string, rate: number): Promise<number> {
  const monthKey = await currentBudgetMonthKey();
  const budgets = await budgetsForMonth(monthKey);
  let count = 0;
  for (const b of budgets) {
    // v1.8.1: пересчитывать только НЕзакрытые бюджеты В СТАРОЙ валюте —
    // isLocked (прошлые периоды) и лимиты других валют не трогаем.
    if (b.isLocked || b.currency !== oldCurrency) continue;
    const converted = Math.round(b.amountMinor * rate);
    if (converted <= 0) continue;
    const saved = stamp({ ...b, amountMinor: converted, currency: newCurrency, periodStartDay: b.periodStartDay }) as Budget;
    await putWithOutbox(getDb(), STORE.budgets, saved, saved.id, saved.updatedAt);
    count++;
  }
  notifyAfterDataChange(); // v2.1.2 (P2): пересчёт порогов после пересчёта лимитов
  return count;
}

// ---------------------------------------------------------------------------
// Danger zone
// ---------------------------------------------------------------------------

/** Полная очистка всех store (Опасная зона). Повторная инициализация — при перезапуске. */
export async function clearAllData(): Promise<void> {
  const db = getDb();
  for (const s of Object.values(STORE) as StoreName[]) {
    await clearStore(db, s);
  }
}

// ---------------------------------------------------------------------------
// ImportBatch (журнал CSV-импорта; подготовка к T4.4)
// ---------------------------------------------------------------------------

export async function addImportBatch(filename: string, accountId: string, rowCount: number): Promise<string> {
  const id = uuid();
  await putOne(getDb(), STORE.importBatches, {
    id,
    importedAt: nowUtc(),
    filename,
    accountId,
    rowCount,
    revertedAt: null,
  });
  return id;
}

function getDb(): IDBDatabase {
  if (!globalThis.__kaznacheiDb) throw new Error("БД не открыта (openDb + setDb)");
  return globalThis.__kaznacheiDb;
}

export function setDb(db: IDBDatabase): void {
  globalThis.__kaznacheiDb = db;
}

declare global {
  // eslint-disable-next-line no-var
  var __kaznacheiDb: IDBDatabase | undefined;
}
