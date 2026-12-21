/**
 * Структура IndexedDB v1.4.0 (реверс-инжиниринг бандла v1.4.0, чанк
 * 0-sgmj-oypj-f.js). Используется ТОЛЬКО для миграции v1 → v2 (T0.5)
 * и разбора v1-бэкапов. В приложении не используется.
 *
 * DB: "kaznachei", version 2. Stores (keyPath "id", autoIncrement):
 * accounts, categories, transactions, recurring; settings (keyPath "key").
 */

export type V1TxType = "income" | "expense" | "transfer";
export type V1Frequency = "daily" | "weekly" | "monthly";

export interface V1Transaction {
  id: number;
  type: V1TxType;
  amount: number;
  category_id: number | null;
  date: string; // "YYYY-MM-DD"
  description: string | null;
  currency: string;
  is_template: boolean;
  account_id: number | null;
  account_to_id: number | null;
  created_at: string;
  updated_at: string | null;
}

export interface V1Account {
  id: number;
  name: string;
  icon: string;
  initial_balance: number;
  is_active: boolean;
  created_at: string;
}

export interface V1Category {
  id: number;
  name: string;
  type: "income" | "expense";
  is_active: boolean;
  monthly_limit: number;
  created_at: string;
}

export interface V1Recurring {
  id: number;
  type: V1TxType;
  amount: number;
  category_id: number | null;
  next_date: string;
  description: string | null;
  currency: string;
  account_id: number | null;
  frequency: V1Frequency;
  is_active: boolean;
  created_at: string;
}

export interface V1Setting {
  key: string;
  value: string;
}

export interface V1Dump {
  accounts?: V1Account[];
  categories: V1Category[];
  transactions: V1Transaction[];
  settings?: V1Setting[];
  recurring?: V1Recurring[];
}

export const V1_STORES = ["accounts", "categories", "transactions", "recurring", "settings"] as const;
