import { isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm';

import { kilocode_users } from './schema';

/**
 * Account columns that can mark an account unavailable, named however a
 * caller references them: the table itself, or an alias inside a join or
 * subquery. Typed by column so the predicate can read the same conditions
 * from either relation.
 */
export type AccountBlockRelation = {
  readonly blocked_at: AnyColumn;
  readonly blocked_reason: AnyColumn;
};

/**
 * The canonical SQL counterpart of `isBlockedAccount`: an account is
 * unblocked when `blocked_at` is null and `blocked_reason` is null or empty.
 * Outer-parenthesized so it composes safely under boolean operators and emits
 * no bind parameters.
 */
export function unblockedAccountSql(account: AccountBlockRelation = kilocode_users): SQL {
  return sql`(${isNull(account.blocked_at)} and (${isNull(account.blocked_reason)} or ${account.blocked_reason} = ''))`;
}
