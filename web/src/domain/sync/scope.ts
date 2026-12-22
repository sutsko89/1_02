/**
 * ScopeFilter — видимость личных счетов (T2.4).
 *
 * Счёт со visibility "personal" виден только владельцу (ownerMemberId);
 * "shared" — всем участникам семьи. Фильтр един для всех списков
 * (лента, балансы, выбор счёта) и хранится в FamilySettings.defaultScopeFilter
 * (дефолт — "shared_and_mine").
 */

import { ScopeFilter, Account, Transaction } from "@/db/schema";

/**
 * Какие счета видны при данном фильтре:
 *  - "shared_and_mine" (дефолт): общие + мои (личные и общие, где я владелец);
 *  - "shared_only": только общие;
 *  - "mine_only": только мои — и личные, и общие, где я владелец;
 *  - "all_family": всё (режим обзора: общие + чужие личные помечены,
 *    но по умолчанию НЕ используется — только по явному выбору пользователя).
 */
export function isAccountVisible(account: Pick<Account, "visibility" | "ownerMemberId">, currentMemberId: string, scope: ScopeFilter): boolean {
  switch (scope) {
    case "shared_only":
      return account.visibility === "shared";
    case "mine_only":
      return account.ownerMemberId === currentMemberId;
    case "all_family":
      return true;
    case "shared_and_mine":
    default:
      return account.visibility === "shared" || account.ownerMemberId === currentMemberId;
  }
}

/** Отфильтрованный список активных счетов (архив/tombstone фильтруются ДО вызова). */
export function visibleAccounts<T extends Pick<Account, "visibility" | "ownerMemberId">>(
  accounts: readonly T[],
  currentMemberId: string,
  scope: ScopeFilter,
): T[] {
  return accounts.filter((a) => isAccountVisible(a, currentMemberId, scope));
}

/** Множество id видимых счетов (для фильтрации ленты одним проходом). */
export function visibleAccountIds(accounts: readonly Pick<Account, "id" | "visibility" | "ownerMemberId">[], currentMemberId: string, scope: ScopeFilter): Set<string> {
  return new Set(visibleAccounts(accounts, currentMemberId, scope).map((a) => a.id));
}

/**
 * Лента операций: видны только операции, затрагивающие ХОТЯ БЫ ОДИН видимый
 * счёт (списания — видимый счёт-источник; переводы между своими счетами —
 * обе стороны; перевод на чужой личный счёт — виден отправителю).
 * tombstones удаляются здесь же.
 */
export function filterTxByScope<T extends Transaction>(
  txs: readonly T[],
  accounts: readonly Pick<Account, "id" | "visibility" | "ownerMemberId">[],
  currentMemberId: string,
  scope: ScopeFilter,
): T[] {
  const visible = visibleAccountIds(accounts, currentMemberId, scope);
  return txs.filter((t) => !t.deletedAt && (visible.has(t.accountId) || (t.toAccountId != null && visible.has(t.toAccountId))));
}
