/**
 * Миграция IndexedDB v1.4.0 → v2 (T0.5.3). Чистая трансформация: на входе
 * снимок v1 (или в памяти, или из store `_migration_backup_v1`), на выходе —
 * записи v2. Идемпотентность обеспечена на уровне вызова: повторный запуск
 * на тех же входных данных даёт тот же результат (uuid-функция инъектируется).
 */
import {
  Account,
  Budget,
  Category,
  Device,
  FamilySettings,
  LocalDeviceSettings,
  Member,
  RecurringRule,
  Template,
  Transaction,
} from "./schema";
import type { V1Dump, V1Setting, V1Transaction } from "./v1";
import { FAMILY_SETTINGS_ID } from "./ids";
import { CURRENCIES } from "@/domain/money";
import { DEFAULT_CATEGORY_VISUALS, defaultVisualFor } from "@/domain/category-visuals";

/** Палитра v1.4.0 (для цветов новых записей). */
export const PALETTE = [
  "#2E7D32",
  "#1976D2",
  "#E53935",
  "#F9A825",
  "#8E24AA",
  "#00897B",
  "#F4511E",
  "#3949AB",
  "#6D4C41",
  "#546E7A",
] as const;

/** Дефолтные категории v1.4.0 (ensureDefaultData) + визуалы T1.2.2. */
export const DEFAULT_CATEGORIES: ReadonlyArray<{ name: string; type: "income" | "expense"; icon: string; color: string }> = [
  { name: "Зарплата", type: "income", ...DEFAULT_CATEGORY_VISUALS["Зарплата"] },
  { name: "Премия", type: "income", ...DEFAULT_CATEGORY_VISUALS["Премия"] },
  { name: "Подработка", type: "income", ...DEFAULT_CATEGORY_VISUALS["Подработка"] },
  { name: "Инвестиции", type: "income", ...DEFAULT_CATEGORY_VISUALS["Инвестиции"] },
  { name: "Прочие доходы", type: "income", ...DEFAULT_CATEGORY_VISUALS["Прочие доходы"] },
  { name: "Продукты", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Продукты"] },
  { name: "Транспорт", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Транспорт"] },
  { name: "Жильё", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Жильё"] },
  { name: "Коммунальные услуги", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Коммунальные услуги"] },
  { name: "Связь", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Связь"] },
  { name: "Развлечения", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Развлечения"] },
  { name: "Одежда", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Одежда"] },
  { name: "Здоровье", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Здоровье"] },
  { name: "Образование", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Образование"] },
  { name: "Прочие расходы", type: "expense", ...DEFAULT_CATEGORY_VISUALS["Прочие расходы"] },
];

export interface MigrationContext {
  deviceId: string;
  platform: "android" | "web";
  nowUtc: string; // ISO
  today: string; // "YYYY-MM-DD" — для monthKey бюджетов
  uuid: () => string;
}

export interface MigrationOutput {
  member: Member;
  device: Device;
  familySettings: FamilySettings;
  localSettings: LocalDeviceSettings;
  accounts: Account[];
  categories: Category[];
  transactions: Transaction[];
  templates: Template[];
  recurringRules: RecurringRule[];
  budgets: Budget[];
  /** oldId → newId (для диагностики). */
  mapping: {
    accounts: Map<number, string>;
    categories: Map<number, string>;
    transactions: Map<number, string>;
    recurring: Map<number, string>;
  };
}

function norm(v1Theme: string | undefined): LocalDeviceSettings["theme"] {
  return v1Theme === "light" || v1Theme === "dark" || v1Theme === "system" ? v1Theme : "system";
}

function guessAccountType(name: string): Account["type"] {
  const n = name.toLowerCase();
  if (n.includes("нал")) return "cash";
  if (n.includes("кред")) return "credit";
  if (n.includes("вклад") || n.includes("копил")) return "savings";
  return "debit";
}

/** ISO-день недели (1=Пн .. 7=Вс) для "YYYY-MM-DD". */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0=Вс..6=Сб
  return d === 0 ? 7 : d;
}

export function monthKeyOf(date: string): string {
  return date.slice(0, 7);
}

export function migrateV1Dump(dump: V1Dump, ctx: MigrationContext): MigrationOutput {
  const accountsIn = dump.accounts ?? [];
  const categoriesIn = dump.categories ?? [];
  const transactionsIn = dump.transactions ?? [];
  const recurringIn = dump.recurring ?? [];
  const settingsIn = dump.settings ?? [];

  const setting = (key: string): string | undefined =>
    settingsIn.find((s: V1Setting) => s.key === key)?.value;

  const baseCurrency = (setting("base_currency") || "RUB").toUpperCase();

  const member: Member = {
    id: ctx.uuid(),
    name: "Я",
    color: "#2E7D32",
    avatarInitial: "Я",
    updatedAt: ctx.nowUtc,
    deletedAt: null,
    deviceId: ctx.deviceId,
    authorId: "", // заполняется после создания member.id
  };
  member.authorId = member.id;

  const device: Device = {
    id: ctx.deviceId,
    memberId: member.id,
    label: "Устройство",
    platform: ctx.platform,
    lastSeenAt: ctx.nowUtc,
    isRevoked: false,
    updatedAt: ctx.nowUtc,
    deletedAt: null,
    deviceId: ctx.deviceId,
    authorId: member.id,
  };

  const familySettings: FamilySettings = {
    id: FAMILY_SETTINGS_ID,
    baseCurrency,
    budgetPeriodStartDay: 1,
    defaultScopeFilter: "shared_and_mine",
    updatedAt: ctx.nowUtc,
    deletedAt: null,
    deviceId: ctx.deviceId,
    authorId: member.id,
  };

  const localSettings: LocalDeviceSettings = {
    deviceId: ctx.deviceId,
    currentMemberId: member.id,
    theme: norm(setting("theme")),
    hideAmounts: false,
    hapticsEnabled: true,
    pinEnabled: false,
    biometricEnabled: false,
    autoLockSeconds: 0,
    lastUsedAccountByType: {},
    lastCursor: null,
    firedBudgetAlerts: [],
    reminderConfig: {
      recurringEnabled: false,
      recurringTime: "10:00",
      budgetAlertsEnabled: true,
      eveningEnabled: false,
      eveningTime: "21:00",
    },
    migratedV1: true,
    migrationSnapshotAt: ctx.nowUtc,
  };

  // --- маппинг старых числовых ID → UUIDv4 ---
  const accMap = new Map<number, string>();
  const accounts: Account[] = accountsIn.map((a, i) => {
    const id = ctx.uuid();
    accMap.set(a.id, id);
    return {
      id,
      name: a.name,
      type: guessAccountType(a.name),
      currency: baseCurrency,
      initialBalanceMinor: Math.round((a.initial_balance ?? 0) * 100),
      ownerMemberId: member.id,
      visibility: "shared",
      icon: a.icon || "💳",
      color: PALETTE[i % PALETTE.length],
      sortOrder: i,
      isArchived: !a.is_active,
      includeInTotal: true,
      updatedAt: ctx.nowUtc,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: member.id,
    };
  });

  const catMap = new Map<number, string>();
  const categories: Category[] = categoriesIn.map((c, i) => {
    const id = ctx.uuid();
    catMap.set(c.id, id);
    const visual = defaultVisualFor(c.name, i);
    return {
      id,
      name: c.name,
      type: c.type,
      icon: visual.icon,
      color: visual.color,
      sortOrder: i,
      isArchived: !c.is_active,
      updatedAt: ctx.nowUtc,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: member.id,
    };
  });

  // Бюджеты из месячных лимитов категорий v1 (monthly_limit > 0).
  const budgets: Budget[] = [];
  let budgetIdx = 0;
  for (const c of categoriesIn) {
    if (c.monthly_limit > 0) {
      const catId = catMap.get(c.id);
      if (!catId) continue;
      budgets.push({
        id: ctx.uuid(),
        categoryId: catId,
        amountMinor: Math.round(c.monthly_limit * 100),
        currency: baseCurrency,
        periodStartDay: 1,
        monthKey: monthKeyOf(ctx.today),
        rolloverEnabled: false,
        isLocked: false,
        updatedAt: ctx.nowUtc,
        deletedAt: null,
        deviceId: ctx.deviceId,
        authorId: member.id,
      });
      budgetIdx++;
    }
  }
  void budgetIdx;

  // T0.5: если операции/правила есть, а счетов в старой БД не оказалось —
  // создаём восстановительный счёт: пустая строка в accountId недопустима
  // (инвариант v2: Transaction.accountId — обязательная непустая ссылка).
  let fallbackAccountId = accounts[0]?.id ?? "";
  if (!fallbackAccountId && (transactionsIn.length > 0 || recurringIn.length > 0)) {
    const recovered: Account = {
      id: ctx.uuid(),
      name: "Восстановленный счёт",
      type: "debit",
      currency: baseCurrency,
      initialBalanceMinor: 0,
      ownerMemberId: member.id,
      visibility: "shared",
      icon: "💳",
      color: PALETTE[accounts.length % PALETTE.length],
      sortOrder: accounts.length,
      isArchived: false,
      includeInTotal: true,
      updatedAt: ctx.nowUtc,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: member.id,
    };
    accounts.push(recovered);
    fallbackAccountId = recovered.id;
  }
  const txMap = new Map<number, string>();
  const transactions: Transaction[] = [];
  const templates: Template[] = [];

  for (const t of transactionsIn as V1Transaction[]) {
    const accountId = (t.account_id != null ? accMap.get(t.account_id) : undefined) ?? fallbackAccountId;
    const toAccountId = t.account_to_id != null ? accMap.get(t.account_to_id) ?? null : null;
    const categoryId =
      t.type !== "transfer" && t.category_id != null ? catMap.get(t.category_id) ?? null : null;
    const currency = (t.currency || baseCurrency).toUpperCase();
    const amountMinor = Math.round(t.amount * 100);
    const createdAt = t.created_at || ctx.nowUtc;
    const updatedAt = t.updated_at || createdAt;
    if (t.is_template) {
      const id = ctx.uuid();
      txMap.set(t.id, id);
      templates.push({
        id,
        type: t.type,
        amountMinor,
        currency,
        accountId,
        toAccountId,
        categoryId,
        description: t.description ?? "",
        createdAt,
        updatedAt,
      });
      continue;
    }
    const id = ctx.uuid();
    txMap.set(t.id, id);
    transactions.push({
      id,
      type: t.type,
      amountMinor,
      currency,
      baseCurrencyCode: baseCurrency,
      exchangeRateToBase: currency === baseCurrency ? 1.0 : 1.0, // курсы в v1 отсутствовали
      accountId,
      toAccountId: t.type === "transfer" ? toAccountId : null,
      toAmountMinor: null,
      feeMinor: 0,
      categoryId,
      date: t.date,
      description: t.description ?? "",
      tagIds: [],
      recurringRuleId: null,
      debtId: null,
      debtAction: null,
      importBatchId: null,
      createdAt,
      receiptId: null,
      updatedAt,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: member.id,
    });
  }

  const rules: RecurringRule[] = recurringIn.map((r) => {
    const id = ctx.uuid();
    return {
      id,
      type: r.type,
      amountMinor: Math.round(r.amount * 100),
      currency: (r.currency || baseCurrency).toUpperCase(),
      accountId: (r.account_id != null ? accMap.get(r.account_id) : undefined) ?? fallbackAccountId,
      toAccountId: null,
      categoryId:
        r.type !== "transfer" && r.category_id != null ? catMap.get(r.category_id) ?? null : null,
      description: r.description ?? "",
      tagIds: [],
      frequency: r.frequency,
      interval: 1,
      daysOfWeek: r.frequency === "weekly" ? [isoWeekday(r.next_date)] : null,
      dayOfMonth: r.frequency === "monthly" ? Number(r.next_date.slice(8, 10)) : null,
      startDate: r.next_date, // первая неприменённая дата = next_date из v1
      endDate: null,
      lastAppliedDate: null,
      skippedDates: [],
      isPaused: !r.is_active,
      updatedAt: ctx.nowUtc,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: member.id,
    };
  });

  return {
    member,
    device,
    familySettings,
    localSettings,
    accounts,
    categories,
    transactions,
    templates,
    recurringRules: rules,
    budgets,
    mapping: { accounts: accMap, categories: catMap, transactions: txMap, recurring: new Map() },
  };
}

/** Дефолтные данные для чистой установки (аналог ensureDefaultData v1.4.0). */
export function freshSeed(ctx: MigrationContext): MigrationOutput {
  const dump: V1Dump = {
    accounts: [],
    categories: [],
    transactions: [],
    settings: [{ key: "base_currency", value: "RUB" }, { key: "theme", value: "system" }],
    recurring: [],
  };
  const out = migrateV1Dump(dump, ctx);
  const now = ctx.nowUtc;
  const categories: Category[] = DEFAULT_CATEGORIES.map((c, i) => ({
    id: ctx.uuid(),
    name: c.name,
    type: c.type,
    icon: c.icon,
    color: c.color,
    sortOrder: i,
    isArchived: false,
    updatedAt: now,
    deletedAt: null,
    deviceId: ctx.deviceId,
    authorId: out.member.id,
  }));
  const accounts: Account[] = [
    {
      id: ctx.uuid(),
      name: "Основной счёт",
      type: "debit",
      currency: out.familySettings.baseCurrency,
      initialBalanceMinor: 0,
      ownerMemberId: out.member.id,
      visibility: "shared",
      icon: "💳",
      color: PALETTE[0],
      sortOrder: 0,
      isArchived: false,
      includeInTotal: true,
      updatedAt: now,
      deletedAt: null,
      deviceId: ctx.deviceId,
      authorId: out.member.id,
    },
  ];
  out.categories = categories;
  out.accounts = accounts;
  // Чистая установка: снимок v1 отсутствует.
  out.localSettings.migrationSnapshotAt = null;
  return out;
}

export function isKnownCurrency(code: string): boolean {
  return CURRENCIES.some((c) => c.code === code);
}

/**
 * Бэкфилл иконок/цветов категорий (T1.2.2) — идемпотентно, вызывается при
 * каждом старте: категории без визуала (например, созданные в v1.4.1)
 * получают дефолт по имени или по индексу. Возвращает только изменённые записи.
 */
export function backfillCategoryVisuals(categories: Category[]): Category[] {
  const changed: Category[] = [];
  categories.forEach((c, i) => {
    if (c.icon && c.color) return;
    const visual = defaultVisualFor(c.name, i);
    changed.push({ ...c, icon: c.icon || visual.icon, color: c.color || visual.color });
  });
  return changed;
}
