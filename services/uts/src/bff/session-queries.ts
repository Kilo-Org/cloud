import {
  and,
  eq,
  gt,
  gte,
  isNull,
  lt,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper,
} from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import {
  UTS_BROWSER_REAUTH_MAX_AGE_SECONDS,
  UTS_BROWSER_SESSION_ABSOLUTE_SECONDS,
  UTS_BROWSER_SESSION_IDLE_SECONDS,
  UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, dpopProofs, revocations } from '../db/schema';
import type { OrgAuthority } from '../sso-authority/ports';
import { originalConnectionLive } from '../subjects/selected-sso';

export const byteaParameter = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** How stale a browser session must be before a read renews it, in seconds. */
export const BROWSER_SESSION_TOUCH_SECONDS = 300;
/** The idle renewal a live browser session receives (design 5.3), in SQL. */
export const browserSessionIdleInterval = sql`make_interval(days => ${UTS_BROWSER_SESSION_IDLE_SECONDS / 86_400})`;
/** The absolute browser-session lifetime (design 5.3), in SQL. */
export const browserSessionAbsoluteInterval = sql`make_interval(days => ${UTS_BROWSER_SESSION_ABSOLUTE_SECONDS / 86_400})`;
/** How stale a browser session must be before a read renews it, in SQL. */
export const browserSessionTouchInterval = sql`make_interval(secs => ${BROWSER_SESSION_TOUCH_SECONDS})`;
/** The staff-mint step-up window, in SQL: a passkey proof bound to the staff purpose. */
export const staffStepUpInterval = sql`make_interval(secs => ${UTS_BROWSER_STAFF_STEP_UP_MAX_AGE_SECONDS})`;
/** The Tier B recent-sign-in window, in SQL. */
export const recentSignInInterval = sql`make_interval(secs => ${UTS_BROWSER_REAUTH_MAX_AGE_SECONDS})`;

/**
 * The raw-SQL session conditions over the `bs`/`a` aliases every snapshot statement uses:
 * live session, active account, prepared-hold mask. One fragment each, so the read-only
 * snapshot and the device list cannot drift apart.
 */
export const browserSessionLiveSql = sql`(bs.status = 'active'
  AND bs.idle_expires_at > now()
  AND bs.expires_at > now()
  AND (a.revoked_before IS NULL OR a.revoked_before < bs.handle_issued_at)
  AND NOT EXISTS (
    SELECT 1 FROM uts.revocations AS r
    WHERE r.kind = 'subject'
      AND r.subject_id = bs.account_id
      AND r.revoked_before >= bs.handle_issued_at
  ))`;
export const browserAccountActiveSql = sql`(a.status = 'active')`;
export const browserAccountHeldSql = sql`(a.status = 'blocked' AND EXISTS (
  SELECT 1 FROM uts.authority_holds AS h
  WHERE h.subject = a.id
    AND h.state = 'prepared'
    AND h.saved_status = 'active'
))`;

export async function acceptClientAssertion(
  tx: UtsDb,
  jkt: Uint8Array,
  jti: string,
  expiresAt: Date
) {
  const [accepted] = await tx
    .insert(dpopProofs)
    .values({ jkt: byteaParameter(jkt), jti, expiresAt: expiresAt.toISOString() })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return accepted !== undefined;
}

export function subjectNotRevoked(db: UtsDb, subject: SQLWrapper, issued: SQLWrapper) {
  const cutoff = alias(accounts, 'subject_cutoff');
  return and(
    notExists(
      db
        .select({ id: revocations.id })
        .from(revocations)
        .where(
          and(
            eq(revocations.kind, 'subject'),
            eq(revocations.subjectId, subject),
            gte(revocations.revokedBefore, issued)
          )
        )
    ),
    notExists(
      db
        .select({ id: cutoff.id })
        .from(cutoff)
        .where(and(eq(cutoff.id, subject), gte(cutoff.revokedBefore, issued)))
    )
  );
}

/**
 * The only browser-session columns a snapshot's consumers read: the read/ticket/mint paths and
 * the session-end/workflow authorization checks name exactly these. Every other column
 * (`token_hash`, `user_agent`, `client_ip`, geo fields, audit stamps, ...) stays in the table
 * and in the statement's predicates, but is never projected into the Worker.
 */
export type BrowserSessionProjection = Pick<
  typeof browserSessions.$inferSelect,
  | 'id'
  | 'accountId'
  | 'idleExpiresAt'
  | 'expiresAt'
  | 'revokedAt'
  | 'revokeReason'
  | 'handleIssuedAt'
  | 'handleAuthTime'
  | 'handleAmr'
  | 'ssoConnectionId'
  | 'ssoOrganizationId'
  | 'handleStepUpPurpose'
>;

export type BrowserSessionState = {
  session: BrowserSessionProjection;
  /** The session row and its device revocation fence are current, whatever the account says. */
  sessionLive: boolean;
  accountActive: boolean;
  /** A prepared hold that saved an active account masks the account as blocked. */
  accountHeld: boolean;
  /** Transaction `now()::text` from the same snapshot, for a caller's mint time. */
  at: string;
  /** `last_seen_at` is older than five minutes from that same `now()`, in SQL. */
  needsTouch: boolean;
  /** A passkey sign-in within ten minutes of that same `now()`, in SQL. */
  freshPasskey: boolean;
};

type ProjectionKey = keyof BrowserSessionProjection;

/** The `BrowserSessionProjection` columns of `browser_sessions` or an alias of it. */
export function browserSessionColumns<Table extends Record<ProjectionKey, AnyPgColumn>>(
  table: Table
): Pick<Table, ProjectionKey> {
  return {
    id: table.id,
    accountId: table.accountId,
    idleExpiresAt: table.idleExpiresAt,
    expiresAt: table.expiresAt,
    revokedAt: table.revokedAt,
    revokeReason: table.revokeReason,
    handleIssuedAt: table.handleIssuedAt,
    handleAuthTime: table.handleAuthTime,
    handleAmr: table.handleAmr,
    ssoConnectionId: table.ssoConnectionId,
    ssoOrganizationId: table.ssoOrganizationId,
    handleStepUpPurpose: table.handleStepUpPurpose,
  };
}

const sessionRow = alias(browserSessions, 'session_row');

const sessionProjection = browserSessionColumns(sessionRow);

/** The `webSessionState`-shaped snapshot columns over the `bs`/`a` aliases. */
const sessionStateColumnsSql = sql`
  bs.id, bs.account_id,
  bs.idle_expires_at::text AS idle_expires_at, bs.expires_at::text AS expires_at,
  bs.revoked_at::text AS revoked_at, bs.revoke_reason,
  bs.handle_issued_at::text AS handle_issued_at,
  bs.handle_auth_time::text AS handle_auth_time, bs.handle_amr::text[] AS handle_amr,
  bs.sso_connection_id, bs.sso_organization_id,
  bs.handle_step_up_purpose,
  ${browserSessionLiveSql} AS session_live,
  ${browserAccountActiveSql} AS account_active,
  ${browserAccountHeldSql} AS account_held,
  now()::text AS at,
  ((bs.last_seen_at < now() - ${browserSessionTouchInterval}) IS TRUE) AS needs_touch,
  (((bs.handle_amr @> array['passkey']::uts.auth_method[]) IS TRUE
    AND (bs.handle_auth_time > now() - ${staffStepUpInterval}) IS TRUE)) AS fresh_passkey
`;

/**
 * One statement's view of a browser session and its account. Every value comes from one SQL
 * snapshot, so a caller never reads a live session and then a blocked account from a hold that
 * committed in between: the hold's own answer is `temporarily_unavailable`, while a session that
 * ended, expired or was revoked stays `invalid_session` even during a hold.
 */
export async function webSessionState(
  db: UtsDb,
  handleHash: Uint8Array,
  lock?: 'update'
): Promise<BrowserSessionState | undefined> {
  const sessionLive = and(
    eq(sessionRow.status, 'active'),
    gt(sessionRow.idleExpiresAt, sql`now()`),
    gt(sessionRow.expiresAt, sql`now()`),
    // The accounts row is already joined, so its revocation fence reads directly off it; the
    // subject revocations table keeps its fence.
    or(isNull(accounts.revokedBefore), lt(accounts.revokedBefore, sessionRow.handleIssuedAt)),
    notExists(
      db
        .select({ id: revocations.id })
        .from(revocations)
        .where(
          and(
            eq(revocations.kind, 'subject'),
            eq(revocations.subjectId, sessionRow.accountId),
            gte(revocations.revokedBefore, sessionRow.handleIssuedAt)
          )
        )
    )
  );
  const query = db
    .select({
      session: sessionProjection,
      sessionLive: sql<boolean>`${sessionLive}`,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld: sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
        SELECT 1 FROM uts.authority_holds AS h
        WHERE h.subject = ${accounts.id}
          AND h.state = 'prepared'
          AND h.saved_status = 'active'
      ))`,
      at: sql<string>`now()::text`,
      needsTouch: sql<boolean>`(${sessionRow.lastSeenAt} < now() - ${browserSessionTouchInterval}) IS TRUE`,
      freshPasskey: sql<boolean>`((${sessionRow.handleAmr} @> array['passkey']::uts.auth_method[]) IS TRUE AND (${sessionRow.handleAuthTime} > now() - ${staffStepUpInterval}) IS TRUE)`,
    })
    .from(sessionRow)
    .innerJoin(accounts, eq(accounts.id, sessionRow.accountId))
    .where(eq(sessionRow.handleHash, byteaParameter(handleHash)));
  const [state] = await (lock === 'update' ? query.for('update', { of: sessionRow }) : query);
  return state;
}

export type AssertionUse = { jkt: Uint8Array; jti: string; expiresAt: Date };

/** One browser-session snapshot plus whether this statement spent the caller's assertion. */
export type WebSessionStateWithProof = {
  state: BrowserSessionState | undefined;
  proofAccepted: boolean;
  /**
   * Whether the session's original WorkOS connection is still live, where the caller resolved
   * it (`sessionSso`); true when no connection check was resolved or none is needed. A failed
   * resolution throws inside the caller's transaction (rolling the assertion spend back),
   * except under the prepared-hold mask, whose retryable answer is unchanged.
   */
  connectionLive: boolean;
  /** Whether the optional shared subject advisory lock was acquired (true when not requested). */
  subjectLocked: boolean;
};

/**
 * One raw `sessionStateWithAssertion` row: only the projected session columns (see
 * `BrowserSessionProjection`), each carrying its schema type so a type change is a compile
 * error at the mapping below, widened with null only where the LEFT JOIN anchor can produce it.
 */
type SessionStateRow = {
  id: string | null;
  account_id: BrowserSessionProjection['accountId'] | null;
  idle_expires_at: BrowserSessionProjection['idleExpiresAt'] | null;
  expires_at: BrowserSessionProjection['expiresAt'] | null;
  revoked_at: BrowserSessionProjection['revokedAt'];
  revoke_reason: BrowserSessionProjection['revokeReason'];
  handle_issued_at: BrowserSessionProjection['handleIssuedAt'];
  handle_auth_time: BrowserSessionProjection['handleAuthTime'];
  handle_amr: BrowserSessionProjection['handleAmr'];
  sso_connection_id: BrowserSessionProjection['ssoConnectionId'];
  sso_organization_id: BrowserSessionProjection['ssoOrganizationId'];
  handle_step_up_purpose: BrowserSessionProjection['handleStepUpPurpose'];
  session_live: boolean | null;
  account_active: boolean | null;
  account_held: boolean | null;
  at: string | null;
  needs_touch: boolean | null;
  fresh_passkey: boolean | null;
  proof_accepted: boolean;
  subject_locked?: boolean | null;
};

/**
 * The `webSessionState` snapshot and the assertion spend in one statement: the `proof` CTE
 * inserts the proof only where `consume` holds over the same snapshot, and the outer anchor
 * keeps one row (with `proof_accepted`) even when no session matches the handle. The raw row is
 * the boundary here: a present session's NOT NULL columns cannot be null, so one guard over
 * them narrows the row before the typed mapping below.
 */
async function sessionStateWithAssertion(
  db: UtsDb,
  handleHash: Uint8Array,
  assertion: AssertionUse,
  consume: SQL,
  sessionSso?: OrgAuthority | null,
  lockSubject = false
): Promise<WebSessionStateWithProof> {
  const subjectLock = lockSubject
    ? sql`,
    subject_lock AS (
      SELECT pg_try_advisory_xact_lock_shared(
        hashtextextended('uts.subject:' || s.account_id::text, 0)
      ) AS locked
      FROM state AS s
      WHERE s.session_live
        AND s.account_active
        AND s.handle_amr IS NOT NULL
        AND s.handle_auth_time IS NOT NULL
        AND EXISTS (SELECT 1 FROM proof)
    )`
    : sql``;
  const subjectLockedColumn = lockSubject
    ? sql`, coalesce((SELECT locked FROM subject_lock), true)::boolean AS subject_locked`
    : sql``;
  const { rows } = await db.execute<SessionStateRow>(sql`
    WITH state AS (
      SELECT ${sessionStateColumnsSql}
      FROM uts.browser_sessions AS bs
      INNER JOIN uts.accounts AS a ON a.id = bs.account_id
      WHERE bs.handle_hash = ${byteaParameter(handleHash)}
    ),
    proof AS (
      INSERT INTO uts.dpop_proofs (jkt, jti, expires_at)
      SELECT ${byteaParameter(assertion.jkt)}, ${assertion.jti}, ${assertion.expiresAt.toISOString()}
      WHERE ${consume}
      ON CONFLICT (jkt, jti) DO NOTHING
      RETURNING jti
    )${subjectLock}
    SELECT s.*, EXISTS (SELECT 1 FROM proof) AS proof_accepted${subjectLockedColumn}
    FROM (SELECT 1) AS anchor
    LEFT JOIN state AS s ON true
  `);
  const { state, proofAccepted } = mapSessionStateRow(rows[0]);
  if (state === undefined) {
    return {
      state: undefined,
      proofAccepted,
      connectionLive: true,
      subjectLocked: true,
    };
  }
  // The snapshot statement itself takes the shared subject lock when requested, strictly before
  // any caller row-lock statement, so that statement's projected authority fence takes a fresh
  // READ COMMITTED snapshot after the lock is held.
  const subjectLocked = rows[0]?.subject_locked ?? true;
  // A dead original connection reads as ended here exactly as the issuer read answers. The
  // unresolved case throws (see `originalConnectionLive`) so this transaction rolls back and
  // the caller's assertion survives for the retry; under the prepared-hold mask the held
  // answer already wins, so the check is skipped there.
  const heldMask = state.sessionLive && !state.accountActive && state.accountHeld;
  const connectionLive =
    heldMask || !state.sessionLive
      ? true
      : originalConnectionLive(sessionSso, {
          connection: state.session.ssoConnectionId,
          organization: state.session.ssoOrganizationId,
        });
  return { state, proofAccepted, connectionLive, subjectLocked };
}

/** Maps one raw snapshot row to its typed state, or `undefined` when no session matched. */
function mapSessionStateRow(row: SessionStateRow | undefined): {
  state: BrowserSessionState | undefined;
  proofAccepted: boolean;
} {
  // A present session's NOT NULL columns cannot be null: the guard both proves that here and
  // narrows every required field, so the typed literal below needs no cast and a schema column
  // addition fails compilation until this mapping names it.
  if (
    row === undefined ||
    row.id === null ||
    row.account_id === null ||
    row.idle_expires_at === null ||
    row.expires_at === null
  ) {
    return { state: undefined, proofAccepted: row?.proof_accepted ?? false };
  }
  const session: BrowserSessionProjection = {
    id: row.id,
    accountId: row.account_id,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
    handleIssuedAt: row.handle_issued_at,
    handleAuthTime: row.handle_auth_time,
    handleAmr: row.handle_amr,
    ssoConnectionId: row.sso_connection_id,
    ssoOrganizationId: row.sso_organization_id,
    handleStepUpPurpose: row.handle_step_up_purpose,
  };
  return {
    state: {
      session,
      sessionLive: row.session_live ?? false,
      accountActive: row.account_active ?? false,
      accountHeld: row.account_held ?? false,
      at: row.at ?? '',
      needsTouch: row.needs_touch ?? false,
      freshPasskey: row.fresh_passkey ?? false,
    },
    proofAccepted: row.proof_accepted,
  };
}

/**
 * The `/account/browser-sessions/read` spend: the assertion is spent even for a dead session
 * (so a replay still answers `assertion_replay`), except under the prepared-hold mask, where
 * the retrying client's proof must survive.
 */
export async function readWebSessionWithAssertion(
  db: UtsDb,
  handleHash: Uint8Array,
  assertion: AssertionUse,
  sessionSso?: OrgAuthority | null
): Promise<WebSessionStateWithProof> {
  return sessionStateWithAssertion(
    db,
    handleHash,
    assertion,
    sql`NOT EXISTS (SELECT 1 FROM state WHERE session_live AND NOT account_active AND account_held)`,
    sessionSso
  );
}

/**
 * The mint spend: only a live, active session carrying its handle proof spends the assertion;
 * an invalid or held session leaves the proof reusable, exactly as the early returns did.
 */
export async function webSessionStateWithAssertion(
  db: UtsDb,
  handleHash: Uint8Array,
  assertion: AssertionUse,
  sessionSso?: OrgAuthority | null,
  lockSubject = false
): Promise<WebSessionStateWithProof> {
  return sessionStateWithAssertion(
    db,
    handleHash,
    assertion,
    sql`EXISTS (SELECT 1 FROM state WHERE session_live AND account_active AND handle_amr IS NOT NULL AND handle_auth_time IS NOT NULL)`,
    sessionSso,
    lockSubject
  );
}

/** Acquires the exclusive subject lock and returns the handle's account id in one statement. */
async function lockWebSessionSubject(tx: UtsDb, handleHash: Uint8Array): Promise<string | null> {
  const { rows } = await tx.execute<{ account_id: string }>(sql`
    SELECT bs.account_id, pg_advisory_xact_lock(
      hashtextextended('uts.subject:' || bs.account_id::text, 0)
    ) AS locked
    FROM uts.browser_sessions AS bs
    WHERE bs.handle_hash = ${byteaParameter(handleHash)}
  `);
  return rows[0]?.account_id ?? null;
}

export async function lockWebSessionForWrite(tx: UtsDb, handleHash: Uint8Array) {
  const accountId = await lockWebSessionSubject(tx, handleHash);
  if (accountId === null) return undefined;
  const state = await webSessionState(tx, handleHash, 'update');
  return state?.session.accountId === accountId ? state : undefined;
}

/**
 * The write-path lock and assertion spend: the exclusive subject lock follows the handle lookup
 * in statement 1, then statement 2 takes the `FOR UPDATE OF bs` snapshot and spends the client
 * assertion in one CTE. A live session masked by a prepared hold leaves the assertion unspent so
 * the retry succeeds once the hold clears; unknown and ended handles still check the assertion.
 */
export async function lockWebSessionForWriteWithAssertion(
  tx: UtsDb,
  handleHash: Uint8Array,
  assertion: AssertionUse
): Promise<{ state: BrowserSessionState | undefined; proofAccepted: boolean }> {
  const accountId = await lockWebSessionSubject(tx, handleHash);
  if (accountId === null) {
    const proofAccepted = await acceptClientAssertion(
      tx,
      assertion.jkt,
      assertion.jti,
      assertion.expiresAt
    );
    return { state: undefined, proofAccepted };
  }
  const { rows } = await tx.execute<SessionStateRow>(sql`
    WITH state AS (
      SELECT ${sessionStateColumnsSql}
      FROM uts.browser_sessions AS bs
      INNER JOIN uts.accounts AS a ON a.id = bs.account_id
      WHERE bs.handle_hash = ${byteaParameter(handleHash)}
        AND bs.account_id = ${accountId}
      FOR UPDATE OF bs
    ),
    proof AS (
      INSERT INTO uts.dpop_proofs (jkt, jti, expires_at)
      SELECT ${byteaParameter(assertion.jkt)}, ${assertion.jti}, ${assertion.expiresAt.toISOString()}
      WHERE NOT EXISTS (SELECT 1 FROM state WHERE session_live AND account_held)
      ON CONFLICT (jkt, jti) DO NOTHING
      RETURNING jti
    )
    SELECT s.*, EXISTS (SELECT 1 FROM proof) AS proof_accepted
    FROM (SELECT 1) AS anchor
    LEFT JOIN state AS s ON true
  `);
  return mapSessionStateRow(rows[0]);
}
