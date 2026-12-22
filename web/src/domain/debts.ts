/**
 * Долги и займы (T3.5): единая формула остатка — чистая функция без БД.
 *
 * remaining(debt) = principalMinor + sum(increase) − sum(repayment)
 *   по DebtPayment с !deletedAt (в валюте Debt.currency).
 * isClosed ставится АВТОМАТИЧЕСКИ: remaining <= 0.
 *
 * Два вида долгов:
 *  - привязанные к счёту (debt.accountId !== null): движения создают
 *    Transaction с debtId/debtAction (тип — по направлению движения денег по
 *    счёту, см. repo.saveDebtPayment);
 *  - устные/наличные (debt.accountId === null): Transaction НЕ создаётся,
 *    движения хранятся только как DebtPayment с linkedTxId = null.
 */
import { Debt, DebtPayment } from "@/db/schema";

export interface DebtPaymentLike extends Pick<DebtPayment, "kind" | "amountMinor" | "deletedAt"> {}

/** Остаток долга в минорных единицах валюты долга. */
export function debtRemaining(debt: Pick<Debt, "principalMinor">, payments: readonly DebtPaymentLike[]): number {
  let remaining = debt.principalMinor;
  for (const p of payments) {
    if (p.deletedAt) continue;
    remaining += p.kind === "increase" ? p.amountMinor : -p.amountMinor;
  }
  return remaining;
}

/** Авто-закрытие (T3.5.2): долг закрыт, когда остаток <= 0. */
export function isDebtClosed(remaining: number): boolean {
  return remaining <= 0;
}

/** Итого выплачено по долгу (для прогресса погашения). */
export function debtRepaidTotal(payments: readonly DebtPaymentLike[]): number {
  let sum = 0;
  for (const p of payments) {
    if (p.deletedAt || p.kind !== "repayment") continue;
    sum += p.amountMinor;
  }
  return sum;
}

/** Сумма долга к погашению (principal + increases) — база прогресса. */
export function debtPrincipalTotal(debt: Pick<Debt, "principalMinor">, payments: readonly DebtPaymentLike[]): number {
  let sum = debt.principalMinor;
  for (const p of payments) {
    if (p.deletedAt || p.kind !== "increase") continue;
    sum += p.amountMinor;
  }
  return sum;
}

export const DEBT_DIRECTION_LABELS: Record<Debt["direction"], string> = {
  owed_to_me: "Мне должны",
  i_owe: "Я должен",
};

/**
 * Тип операции счёта для движения по долгу, привязанному к счёту.
 * Semantics: income увеличивает баланс счёта, expense уменьшает.
 *  - i_owe + repayment  → деньги уходят со счёта → expense
 *  - i_owe + increase   → заняли ещё → деньги пришли на счёт → income
 *  - owed_to_me + repayment → вернули мне → пришли на счёт → income
 *  - owed_to_me + increase  → одолжил ещё → ушли со счёта → expense
 */
export function debtTxType(direction: Debt["direction"], kind: DebtPayment["kind"]): "income" | "expense" {
  if (direction === "i_owe") return kind === "repayment" ? "expense" : "income";
  return kind === "repayment" ? "income" : "expense";
}

/**
 * debtAction для связанной Transaction (ТЗ: repayment → "repayment",
 * increase → "adjustment").
 */
export function debtActionFor(kind: DebtPayment["kind"]): "repayment" | "adjustment" {
  return kind === "repayment" ? "repayment" : "adjustment";
}
