/**
 * Репозиторий v2: типизированный CRUD над IndexedDB для UI.
 * Все мутации синхронизируемых сущностей проставляют SyncableEntity-метаданные
 * (deviceId/authorId/updatedAt; deletedAt для мягкого удаления).
 */
import {
  Account,
  Budget,
  Category,
  FamilySettings,
  LocalDeviceSettings,
  RecurringRule,
  Template,
  Transaction,
} from "./schema";
import {
  STORE,
  StoreName,
  clearStore,
  deleteKey,
  getAll,
  getOne,
  putMany,
  putOne,
} from "./db";
import { uuid } from "./ids";

export interface RepoContext {
  deviceId: string;
  authorId: string;
  baseCurrency: string;
}

let ctx: RepoContext | null = null;

export function setRepoContext(value: RepoContext): void {
  ctx = value;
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
    ownerMemberId: existing?.ownerMemberId ?? requireCtx().authorId,
    visibility: existing?.visibility ?? "shared",
    icon: input.icon ?? existing?.icon ?? "💳",
    color: input.color ?? existing?.color ?? "#2E7D32",
    sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    isArchived: input.isArchived ?? existing?.isArchived ?? false,
    includeInTotal: input.includeInTotal ?? existing?.includeInTotal ?? true,
  } as Account) as Account;
  await putOne(getDb(), STORE.accounts, stamp(account) as unknown as Account);
  return account;
}

/** Мягкое удаление счёта (операции сохраняются, счёт помечается удалённым). */
export async function deleteAccount(id: string): Promise<void> {
  const existing = await getOne<Account>(getDb(), STORE.accounts, id);
  if (!existing) return;
  await putOne(getDb(), STORE.accounts, stamp({ ...existing, isArchived: true }, true));
}

// ---------------------------------------------------------------------------
// Categories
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
    color: input.color ?? existing?.color ?? "#2E7D32",
    sortOrder: input.sortOrder ?? existing?.sortOrder ?? 0,
    isArchived: input.isArchived ?? existing?.isArchived ?? false,
  } as Category) as Category;
  await putOne(getDb(), STORE.categories, stamp(category) as unknown as Category);
  return category;
}

/** Удаление категории: категория удаляется, её операции — мягко помечаются удалёнными. */
export async function deleteCategory(id: string): Promise<void> {
  const existing = await getOne<Category>(getDb(), STORE.categories, id);
  if (!existing) return;
  const txs = await getAll<Transaction>(getDb(), STORE.transactions);
  const affected = txs.filter((t) => t.categoryId === id && !t.deletedAt);
  for (const t of affected) await putOne(getDb(), STORE.transactions, stamp(t, true));
  await deleteKey(getDb(), STORE.categories, id);
}

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

export interface TxFilter {
  type?: "income" | "expense" | "transfer";
  categoryId?: string | null;
  accountId?: string | null;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

export interface EnrichedTx extends Transaction {
  categoryName: string;
  accountName: string;
  accountToName: string;
}

export async function listTransactions(filter: TxFilter = {}): Promise<EnrichedTx[]> {
  const db = getDb();
  const [txs, cats, accs] = await Promise.all([
    getAll<Transaction>(db, STORE.transactions),
    getAll<Category>(db, STORE.categories),
    getAll<Account>(db, STORE.accounts),
  ]);
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const accLabel = new Map(accs.map((a) => [a.id, `${a.icon} ${a.name}`.trim()]));
  let items = txs.filter((t) => !t.deletedAt);
  if (filter.type) items = items.filter((t) => t.type === filter.type);
  if (filter.categoryId != null) items = items.filter((t) => t.categoryId === filter.categoryId);
  if (filter.accountId != null)
    items = items.filter((t) => t.accountId === filter.accountId || t.toAccountId === filter.accountId);
  if (filter.dateFrom) items = items.filter((t) => t.date >= filter.dateFrom!);
  if (filter.dateTo) items = items.filter((t) => t.date <= filter.dateTo!);
  const enriched: EnrichedTx[] = items.map((t) => ({
    ...t,
    categoryName: t.categoryId ? catName.get(t.categoryId) ?? "" : "",
    accountName: accLabel.get(t.accountId) ?? "",
    accountToName: t.toAccountId ? accLabel.get(t.toAccountId) ?? "" : "",
  }));
  if (filter.search) {
    const q = filter.search.toLowerCase();
    return enriched
      .filter(
        (t) =>
          t.description.toLowerCase().includes(q) ||
          t.categoryName.toLowerCase().includes(q) ||
          t.accountName.toLowerCase().includes(q),
      )
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt.localeCompare(a.createdAt)));
  }
  return enriched.sort(
    (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.createdAt.localeCompare(a.createdAt)),
  );
}

export interface TxInput {
  type: "income" | "expense" | "transfer";
  amountMinor: number;
  currency: string;
  accountId: string;
  toAccountId?: string | null;
  categoryId?: string | null;
  date: string;
  description: string;
}

export async function saveTransaction(input: TxInput, existingId?: string): Promise<Transaction> {
  const c = requireCtx();
  const existing = existingId
    ? await getOne<Transaction>(getDb(), STORE.transactions, existingId)
    : undefined;
  const tx: Transaction = stamp({
    ...(existing ?? {}),
    type: input.type,
    amountMinor: input.amountMinor,
    currency: input.currency,
    baseCurrencyCode: c.baseCurrency,
    exchangeRateToBase: input.currency === c.baseCurrency ? 1.0 : 1.0,
    accountId: input.accountId,
    toAccountId: input.type === "transfer" ? input.toAccountId ?? null : null,
    toAmountMinor: null,
    feeMinor: 0,
    categoryId: input.type === "transfer" ? null : input.categoryId ?? null,
    date: input.date,
    description: input.description,
    tagIds: [],
    recurringRuleId: existing?.recurringRuleId ?? null,
    debtId: null,
    debtAction: null,
    importBatchId: existing?.importBatchId ?? null,
    createdAt: existing?.createdAt ?? nowUtc(),
    receiptId: null,
    id: existingId ?? uuid(),
  } as Transaction) as Transaction;
  await putOne(getDb(), STORE.transactions, stamp(tx) as unknown as Transaction);
  return tx;
}

export async function saveManyTransactions(items: TxInput[]): Promise<Transaction[]> {
  const c = requireCtx();
  const now = nowUtc();
  const txs: Transaction[] = items.map((input) =>
    stamp({
      type: input.type,
      amountMinor: input.amountMinor,
      currency: input.currency,
      baseCurrencyCode: c.baseCurrency,
      exchangeRateToBase: input.currency === c.baseCurrency ? 1.0 : 1.0,
      accountId: input.accountId,
      toAccountId: input.type === "transfer" ? input.toAccountId ?? null : null,
      toAmountMinor: null,
      feeMinor: 0,
      categoryId: input.type === "transfer" ? null : input.categoryId ?? null,
      date: input.date,
      description: input.description,
      tagIds: [],
      recurringRuleId: null,
      debtId: null,
      debtAction: null,
      importBatchId: null,
      createdAt: now,
      receiptId: null,
      id: uuid(),
    } as unknown as Transaction),
  );
  await putMany(getDb(), STORE.transactions, txs.map((t) => stamp(t) as unknown as Transaction));
  return txs;
}

/** Мягкое удаление операции (tombstone). */
export async function deleteTransaction(id: string): Promise<void> {
  const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
  if (!existing) return;
  await putOne(getDb(), STORE.transactions, stamp(existing, true));
}

// ---------------------------------------------------------------------------
// Балансы (целые минорные единицы)
// ---------------------------------------------------------------------------

export function accountBalance(
  account: Pick<Account, "id" | "initialBalanceMinor">,
  txs: Pick<Transaction, "accountId" | "toAccountId" | "type" | "amountMinor" | "deletedAt">[],
): number {
  let balance = account.initialBalanceMinor;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.type === "income" && t.accountId === account.id) balance += t.amountMinor;
    else if (t.type === "expense" && t.accountId === account.id) balance -= t.amountMinor;
    else if (t.type === "transfer") {
      if (t.accountId === account.id) balance -= t.amountMinor;
      if (t.toAccountId === account.id) balance += t.amountMinor;
    }
  }
  return balance;
}

export async function balancesForAccounts(accounts: Account[]): Promise<Map<string, number>> {
  const txs = await getAll<Transaction>(getDb(), STORE.transactions);
  const map = new Map<string, number>();
  for (const a of accounts) map.set(a.id, accountBalance(a, txs));
  return map;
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
    interval: input.interval ?? 1,
    daysOfWeek: input.daysOfWeek ?? existing?.daysOfWeek ?? null,
    dayOfMonth: input.dayOfMonth ?? existing?.dayOfMonth ?? null,
    endDate: input.endDate ?? null,
    lastAppliedDate: input.lastAppliedDate ?? existing?.lastAppliedDate ?? null,
    skippedDates: input.skippedDates ?? [],
    isPaused: input.isPaused ?? existing?.isPaused ?? false,
  } as RecurringRule) as RecurringRule;
  await putOne(getDb(), STORE.recurringRules, stamp(rule) as unknown as RecurringRule);
  return rule;
}

export async function deleteRecurringRule(id: string): Promise<void> {
  const existing = await getOne<RecurringRule>(getDb(), STORE.recurringRules, id);
  if (!existing) return;
  await putOne(getDb(), STORE.recurringRules, stamp(existing, true));
}

// ---------------------------------------------------------------------------
// Budgets (месячные лимиты категорий; v1: category.monthly_limit)
// ---------------------------------------------------------------------------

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

export async function upsertBudget(categoryId: string, monthKey: string, amountMinor: number | null): Promise<void> {
  const db = getDb();
  const all = await getAll<Budget>(db, STORE.budgets);
  const c = requireCtx();
  const existing = all.find(
    (b) => b.categoryId === categoryId && b.monthKey === monthKey && !b.deletedAt,
  );
  if (amountMinor == null || amountMinor <= 0) {
    if (existing) await deleteKey(db, STORE.budgets, existing.id);
    return;
  }
  const budget: Budget = stamp({
    ...(existing ?? {}),
    id: existing?.id ?? uuid(),
    categoryId,
    amountMinor,
    currency: c.baseCurrency,
    periodStartDay: 1,
    monthKey,
    rolloverEnabled: false,
    isLocked: false,
  } as Budget) as Budget;
  await putOne(db, STORE.budgets, stamp(budget) as unknown as Budget);
}

// ---------------------------------------------------------------------------
// Повторяющиеся: обработка наступивших дат (идемпотентно, детерминированные ID)
// ---------------------------------------------------------------------------

/**
 * Создаёт операции по активным правилам за все пропущенные даты до сегодня
 * (семантика v1.4.0). ID: `rec:<ruleId>:<date>` — повторный запуск не создаёт
 * дубликатов. Возвращает количество созданных записей (кап 200, как в v1).
 */
export async function processDueRecurring(): Promise<number> {
  const { dueDates, todayIso } = await import("@/domain/recurrence");
  const { recurringTxId } = await import("./ids");
  const { getOne } = await import("./db");
  const today = todayIso();
  const rules = await listRecurringRules(true);
  let created = 0;
  for (const rule of rules) {
    const dates = dueDates(rule, today);
    if (dates.length === 0) continue;
    let lastApplied: string | null = rule.lastAppliedDate;
    for (const date of dates) {
      const id = recurringTxId(rule.id, date);
      const existing = await getOne<Transaction>(getDb(), STORE.transactions, id);
      if (existing && !existing.deletedAt) {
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
          categoryId: rule.categoryId,
          date,
          description: rule.description,
        },
        existing && existing.deletedAt ? undefined : id,
      );
      lastApplied = date;
      created++;
      if (created >= 200) return created;
    }
    if (lastApplied && lastApplied !== rule.lastAppliedDate) {
      await saveRecurringRule({ id: rule.id, lastAppliedDate: lastApplied });
    }
  }
  return created;
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export async function saveFamilySettings(patch: Partial<FamilySettings>): Promise<FamilySettings> {
  const { loadFamilySettings } = await import("./db");
  const fs = await loadFamilySettings(getDb());
  const updated = stamp({ ...fs, ...patch, id: "family_settings" as const }) as FamilySettings;
  await putOne(getDb(), STORE.familySettings, updated);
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
