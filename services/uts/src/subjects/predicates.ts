import { UTS_BOT_KEY_FLAGGED_GRACE_HOURS } from '@kilocode/uts-contracts';
import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import type { UtsDb } from '../db/client';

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

/**
 * The subject-revocation fence at `issued`: neither a subject revocation row nor the account's
 * durable `revoked_before` cutoff may have advanced to or past the issuance timestamp.
 */
export function subjectRevocationFenceSql(
  subject: SQLWrapper,
  issued: SQLWrapper,
  accountRevokedBefore?: SQLWrapper
): SQL<boolean> {
  const accountFence =
    accountRevokedBefore === undefined
      ? sql`NOT EXISTS (
          SELECT 1 FROM uts.accounts AS subject_cutoff
          WHERE subject_cutoff.id = ${subject}
            AND subject_cutoff.revoked_before >= ${issued}
        )`
      : sql`(${accountRevokedBefore} IS NULL OR ${accountRevokedBefore} < ${issued})`;
  return sql<boolean>`(NOT EXISTS (
    SELECT 1 FROM uts.revocations AS r
    WHERE r.kind = 'subject'
      AND r.subject_id = ${subject}
      AND r.revoked_before >= ${issued}
  ) AND ${accountFence})`;
}

/** The subject-revocation fence as a Drizzle predicate over the supplied columns. */
export function subjectNotRevoked(_db: UtsDb, subject: SQLWrapper, issued: SQLWrapper) {
  return subjectRevocationFenceSql(subject, issued);
}

/**
 * Browser-session liveness: active status, unexpired idle and absolute deadlines, and the
 * subject-revocation fence at the supplied issuance cutoff (session creation time for
 * token-based reads, handle issuance time for handle-based reads).
 */
export function browserSessionLivenessSql(columns: {
  status: SQLWrapper;
  idleExpiresAt: SQLWrapper;
  expiresAt: SQLWrapper;
  accountId: SQLWrapper;
  issuedAt: SQLWrapper;
  accountRevokedBefore?: SQLWrapper;
}): SQL<boolean> {
  return sql<boolean>`(${columns.status} = 'active'
    AND ${columns.idleExpiresAt} > now()
    AND ${columns.expiresAt} > now()
    AND ${subjectRevocationFenceSql(
      columns.accountId,
      columns.issuedAt,
      columns.accountRevokedBefore
    )})`;
}

/**
 * Organization bot-key liveness: not revoked, unexpired, and either active/kept or flagged within
 * the keep grace window. The clock expression is a parameter so callers that read under a
 * statement snapshot keep `now()` while post-lock re-checks keep `clock_timestamp()`.
 */
export function botKeyLivenessSql(
  columns: { status: SQLWrapper; expiresAt: SQLWrapper; flaggedAt: SQLWrapper },
  clock: SQLWrapper = sql`now()`
): SQL<boolean> {
  return sql<boolean>`(${columns.status} <> 'revoked'
    and ${columns.expiresAt} > ${clock}
    and (${columns.status} in ('active', 'kept')
      or (${columns.status} = 'flagged'
        and ${columns.flaggedAt} > ${clock} - make_interval(hours => ${UTS_BOT_KEY_FLAGGED_GRACE_HOURS}))))`;
}

/**
 * Refresh-grant liveness: active grant and device session with unexpired absolute and idle
 * deadlines. It says nothing about the account or the grant's position in the grant tree;
 * callers add those conditions where their path requires them.
 */
export function refreshGrantLivenessSql(columns: {
  status: SQLWrapper;
  deviceStatus: SQLWrapper;
  expiresAt: SQLWrapper;
  idleExpiresAt: SQLWrapper;
}): SQL<boolean> {
  return sql<boolean>`(${columns.status} = 'active'
    AND ${columns.deviceStatus} = 'active'
    AND ${columns.expiresAt} > now()
    AND ${columns.idleExpiresAt} > now())`;
}
