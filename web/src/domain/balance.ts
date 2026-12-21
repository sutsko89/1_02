/**
 * Балансы и итоги периода (T1.1). Чистые функции над Transaction — без БД.
 *
 * Формула баланса счёта (ТЗ T1.1.3):
 *   balance(acc) = acc.initialBalanceMinor
 *                + sum(income.amountMinor on acc where !deletedAt)
 *                - sum(expense.amountMinor on acc where !deletedAt)
 *                - sum(transfer.amountMinor + transfer.feeMinor where transfer.accountId == acc && !deletedAt)
 *                + sum((transfer.toAmountMinor ?? transfer.amountMinor) where transfer.toAccountId == acc && !deletedAt)
 *
 * Инварианты:
 *  - Переводы (amountMinor/toAmountMinor) СТРОГО исключаются из доходов,
 *    расходов и бюджетов.
 *  - Комиссия перевода (feeMinor) хранится внутри записи transfer (без
 *    дочерних операций). В расходах периода она учитывается отдельной
 *    системной строкой «Комиссии переводов» (__system_transfer_fee__).
 */
import { Account, Transaction } from "@/db/schema";

/** Зарезервированный id системной категории «Комиссии переводов». */
export const TRANSFER_FEE_CATEGORY_ID = "__system_transfer_fee__";

export interface TxLike
  extends Pick<
    Transaction,
    "accountId" | "toAccountId" | "type" | "amountMinor" | "toAmountMinor" | "feeMinor" | "currency" | "baseCurrencyCode" | "exchangeRateToBase" | "deletedAt" | "categoryId"
  > {
  id: string;
}

/** Баланс счёта в минорных единицах его валюты (см. формулу выше). */
export function accountBalance(
  account: Pick<Account, "id" | "initialBalanceMinor">,
  txs: readonly TxLike[],
): number {
  let balance = account.initialBalanceMinor;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.type === "income" && t.accountId === account.id) {
      balance += t.amountMinor;
    } else if (t.type === "expense" && t.accountId === account.id) {
      balance -= t.amountMinor;
    } else if (t.type === "transfer") {
      if (t.accountId === account.id) balance -= t.amountMinor + (t.feeMinor || 0);
      if (t.toAccountId === account.id) balance += t.toAmountMinor ?? t.amountMinor;
    }
  }
  return balance;
}

/** Комиссия в базовой валюте операции (целые минорные, округление half-up). */
export function feeInBase(t: TxLike): number {
  return Math.round((t.feeMinor || 0) * (t.exchangeRateToBase || 1));
}

export interface PeriodTotals {
  /** Сумма доходов (без transfer и tombstones). */
  income: number;
  /** Сумма расходов (без transfer и tombstones). */
  expense: number;
  /** Комиссии переводов, сконвертированные по exchangeRateToBase (T1.1.2). */
  transferFees: number;
  /** Итого «расходы + комиссии» — ровно столько входит в __total__ бюджет. */
  expenseWithFees: number;
  net: number;
}

/**
 * Итоги по набору операций. Переводы исключены целиком; их комиссии учтены
 * отдельным полем transferFees (системная строка «Комиссии переводов»).
 * Суммы — в СВОИХ валютах операций (сводка в базовой — на уровне UI с
 * exchangeRateToBase; смешение валют остаётся видимым, как в v1.4.0).
 */
export function totalsByType(txs: readonly TxLike[]): PeriodTotals {
  let income = 0;
  let expense = 0;
  let transferFees = 0;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.type === "income") income += t.amountMinor;
    else if (t.type === "expense") expense += t.amountMinor;
    else if (t.type === "transfer") transferFees += feeInBase(t);
  }
  return {
    income,
    expense,
    transferFees,
    expenseWithFees: expense + transferFees,
    net: income - expense - transferFees,
  };
}

export interface CategorySpend {
  categoryId: string | null;
  amountMinor: number;
  /** true для системной строки комиссий. */
  isSystem?: boolean;
}

/**
 * Разрез расходов по категориям для периода. Переводы исключены;
 * комиссии переводов добавлены системной строкой __system_transfer_fee__
 * (если сумма > 0 — в круговой диаграмме показывается, иначе отсутствует).
 */
export function expensesByCategory(txs: readonly TxLike[]): CategorySpend[] {
  const map = new Map<string, number>();
  let fees = 0;
  for (const t of txs) {
    if (t.deletedAt) continue;
    if (t.type === "expense") {
      const key = t.categoryId ?? "__uncategorized__";
      map.set(key, (map.get(key) ?? 0) + t.amountMinor);
    } else if (t.type === "transfer") {
      fees += feeInBase(t);
    }
  }
  const out: CategorySpend[] = Array.from(map.entries()).map(([categoryId, amountMinor]) => ({
    categoryId: categoryId === "__uncategorized__" ? null : categoryId,
    amountMinor,
  }));
  out.sort((a, b) => b.amountMinor - a.amountMinor);
  if (fees > 0) out.push({ categoryId: TRANSFER_FEE_CATEGORY_ID, amountMinor: fees, isSystem: true });
  return out;
}
