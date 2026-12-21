import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * First-party refresh-grant liveness: the grant and its device session are active and both the
 * absolute and idle deadlines are still ahead. Callers add only their own grant filters, such as
 * `parent_grant_id`, so every authorization read applies the same liveness rules.
 */
export function refreshGrantLiveSql(
  grant: { status: SQLWrapper; expiresAt: SQLWrapper; idleExpiresAt: SQLWrapper },
  session: { status: SQLWrapper }
): SQL<boolean> {
  return sql<boolean>`(${grant.status} = 'active'
    AND ${session.status} = 'active'
    AND ${grant.expiresAt} > now()
    AND ${grant.idleExpiresAt} > now())`;
}

/** An account's active standing, shared by every session and credential authorization read. */
export function accountActiveSql(status: SQLWrapper): SQL<boolean> {
  return sql<boolean>`(${status} = 'active')`;
}

/**
 * Whether a prepared hold masks a blocked account while a credential removal is in flight. A
 * hold that began on an active account masks temporarily; one that began blocked stays terminal.
 */
export function preparedHoldAccountMaskSql(
  status: SQLWrapper,
  accountId: SQLWrapper
): SQL<boolean> {
  return sql<boolean>`(${status} = 'blocked' AND EXISTS (
    SELECT 1 FROM uts.authority_holds AS h
    WHERE h.subject = ${accountId}
      AND h.state = 'prepared'
      AND h.saved_status = 'active'
  ))`;
}
