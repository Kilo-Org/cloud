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
import { alias } from 'drizzle-orm/pg-core';
import { Buffer } from 'node:buffer';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions, dpopProofs, revocations } from '../db/schema';
import { handleAccountId } from '../sso-authority/prefetch';
import { lockSubject } from '../subjects/authority-locks';

export const byteaParameter = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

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

export type BrowserSessionState = {
  session: typeof browserSessions.$inferSelect;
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

const sessionRow = alias(browserSessions, 'session_row');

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
      session: sessionRow,
      sessionLive: sql<boolean>`${sessionLive}`,
      accountActive: sql<boolean>`${accounts.status} = 'active'`,
      accountHeld: sql<boolean>`(${accounts.status} = 'blocked' AND EXISTS (
        SELECT 1 FROM uts.authority_holds AS h
        WHERE h.subject = ${accounts.id}
          AND h.state = 'prepared'
          AND h.saved_status = 'active'
      ))`,
      at: sql<string>`now()::text`,
      needsTouch: sql<boolean>`(${sessionRow.lastSeenAt} < now() - interval '5 minutes') IS TRUE`,
      freshPasskey: sql<boolean>`((${sessionRow.handleAmr} @> array['passkey']::uts.auth_method[]) IS TRUE AND (${sessionRow.handleAuthTime} > now() - interval '10 minutes') IS TRUE)`,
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
};

type BrowserSessionRow = typeof browserSessions.$inferSelect;

/**
 * One raw `sessionStateWithAssertion` row. Every session column carries its schema type (so a
 * schema column addition or type change is a compile error at the mapping below, not a silent
 * cast), widened with null only where the LEFT JOIN anchor can produce it.
 */
type SessionStateRow = {
  id: string | null;
  account_id: BrowserSessionRow['accountId'] | null;
  token_hash: BrowserSessionRow['tokenHash'];
  auth_time: BrowserSessionRow['authTime'] | null;
  amr: BrowserSessionRow['amr'] | null;
  created_at: BrowserSessionRow['createdAt'] | null;
  last_seen_at: BrowserSessionRow['lastSeenAt'] | null;
  idle_expires_at: BrowserSessionRow['idleExpiresAt'] | null;
  expires_at: BrowserSessionRow['expiresAt'] | null;
  user_agent: BrowserSessionRow['userAgent'];
  client_ip: BrowserSessionRow['clientIp'];
  asn: BrowserSessionRow['asn'];
  country: BrowserSessionRow['country'];
  city: BrowserSessionRow['city'];
  status: BrowserSessionRow['status'] | null;
  revoked_at: BrowserSessionRow['revokedAt'];
  revoke_reason: BrowserSessionRow['revokeReason'];
  denied_audited_at: BrowserSessionRow['deniedAuditedAt'];
  cleanup_kept_at: BrowserSessionRow['cleanupKeptAt'];
  device_key_hash: BrowserSessionRow['deviceKeyHash'];
  handle_hash: BrowserSessionRow['handleHash'];
  handle_issued_at: BrowserSessionRow['handleIssuedAt'];
  handle_auth_time: BrowserSessionRow['handleAuthTime'];
  handle_amr: BrowserSessionRow['handleAmr'];
  sso_connection_id: BrowserSessionRow['ssoConnectionId'];
  sso_organization_id: BrowserSessionRow['ssoOrganizationId'];
  selected_sso_activation: BrowserSessionRow['selectedSsoActivation'];
  handle_step_up_purpose: BrowserSessionRow['handleStepUpPurpose'];
  session_live: boolean | null;
  account_active: boolean | null;
  account_held: boolean | null;
  at: string | null;
  needs_touch: boolean | null;
  fresh_passkey: boolean | null;
  proof_accepted: boolean;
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
  consume: SQL
): Promise<WebSessionStateWithProof> {
  const { rows } = await db.execute<SessionStateRow>(sql`
    WITH state AS (
      SELECT
        bs.id, bs.account_id, bs.token_hash, bs.auth_time::text AS auth_time, bs.amr::text[] AS amr,
        bs.created_at::text AS created_at, bs.last_seen_at::text AS last_seen_at,
        bs.idle_expires_at::text AS idle_expires_at, bs.expires_at::text AS expires_at,
        bs.user_agent, bs.client_ip, bs.asn, bs.country, bs.city, bs.status,
        bs.revoked_at::text AS revoked_at, bs.revoke_reason,
        bs.denied_audited_at::text AS denied_audited_at,
        bs.cleanup_kept_at::text AS cleanup_kept_at, bs.device_key_hash, bs.handle_hash,
        bs.handle_issued_at::text AS handle_issued_at,
        bs.handle_auth_time::text AS handle_auth_time, bs.handle_amr::text[] AS handle_amr,
        bs.sso_connection_id, bs.sso_organization_id, bs.selected_sso_activation,
        bs.handle_step_up_purpose,
        (bs.status = 'active'
          AND bs.idle_expires_at > now()
          AND bs.expires_at > now()
          AND (a.revoked_before IS NULL OR a.revoked_before < bs.handle_issued_at)
          AND NOT EXISTS (
            SELECT 1 FROM uts.revocations AS r
            WHERE r.kind = 'subject'
              AND r.subject_id = bs.account_id
              AND r.revoked_before >= bs.handle_issued_at
          )) AS session_live,
        (a.status = 'active') AS account_active,
        (a.status = 'blocked' AND EXISTS (
          SELECT 1 FROM uts.authority_holds AS h
          WHERE h.subject = a.id
            AND h.state = 'prepared'
            AND h.saved_status = 'active'
        )) AS account_held,
        now()::text AS at,
        ((bs.last_seen_at < now() - interval '5 minutes') IS TRUE) AS needs_touch,
        (((bs.handle_amr @> array['passkey']::uts.auth_method[]) IS TRUE
          AND (bs.handle_auth_time > now() - interval '10 minutes') IS TRUE)) AS fresh_passkey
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
    )
    SELECT s.*, EXISTS (SELECT 1 FROM proof) AS proof_accepted
    FROM (SELECT 1) AS anchor
    LEFT JOIN state AS s ON true
  `);
  const row = rows[0];
  // A present session's NOT NULL columns cannot be null: the guard both proves that here and
  // narrows every required field, so the typed literal below needs no cast and a schema column
  // addition fails compilation until this mapping names it.
  if (
    row === undefined ||
    row.id === null ||
    row.account_id === null ||
    row.auth_time === null ||
    row.amr === null ||
    row.created_at === null ||
    row.last_seen_at === null ||
    row.idle_expires_at === null ||
    row.expires_at === null ||
    row.status === null
  ) {
    return { state: undefined, proofAccepted: row?.proof_accepted ?? false };
  }
  const session: BrowserSessionRow = {
    id: row.id,
    accountId: row.account_id,
    tokenHash: row.token_hash,
    authTime: row.auth_time,
    amr: row.amr,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    idleExpiresAt: row.idle_expires_at,
    expiresAt: row.expires_at,
    userAgent: row.user_agent,
    clientIp: row.client_ip,
    asn: row.asn,
    country: row.country,
    city: row.city,
    status: row.status,
    revokedAt: row.revoked_at,
    revokeReason: row.revoke_reason,
    deniedAuditedAt: row.denied_audited_at,
    cleanupKeptAt: row.cleanup_kept_at,
    deviceKeyHash: row.device_key_hash,
    handleHash: row.handle_hash,
    handleIssuedAt: row.handle_issued_at,
    handleAuthTime: row.handle_auth_time,
    handleAmr: row.handle_amr,
    ssoConnectionId: row.sso_connection_id,
    ssoOrganizationId: row.sso_organization_id,
    selectedSsoActivation: row.selected_sso_activation,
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
  assertion: AssertionUse
): Promise<WebSessionStateWithProof> {
  return sessionStateWithAssertion(
    db,
    handleHash,
    assertion,
    sql`NOT EXISTS (SELECT 1 FROM state WHERE session_live AND NOT account_active AND account_held)`
  );
}

/**
 * The mint spend: only a live, active session carrying its handle proof spends the assertion;
 * an invalid or held session leaves the proof reusable, exactly as the early returns did.
 */
export async function webSessionStateWithAssertion(
  db: UtsDb,
  handleHash: Uint8Array,
  assertion: AssertionUse
): Promise<WebSessionStateWithProof> {
  return sessionStateWithAssertion(
    db,
    handleHash,
    assertion,
    sql`EXISTS (SELECT 1 FROM state WHERE session_live AND account_active AND handle_amr IS NOT NULL AND handle_auth_time IS NOT NULL)`
  );
}

export async function lockWebSessionForWrite(tx: UtsDb, handleHash: Uint8Array) {
  const accountId = await handleAccountId(tx, handleHash);
  if (accountId === null) return undefined;
  await lockSubject(tx, accountId);
  const state = await webSessionState(tx, handleHash, 'update');
  return state?.session.accountId === accountId ? state : undefined;
}

export type WebSessionRead =
  | { outcome: 'active'; session: typeof browserSessions.$inferSelect }
  /** A prepared authority hold masks the account: the same handle works once it clears. */
  | { outcome: 'temporarily_unavailable' }
  | { outcome: 'invalid_session' };

/**
 * The one classification every browser-session handle operation makes: a session that ended,
 * expired or was revoked is `invalid_session` first, so a hold can never revive it; a live
 * session on an active account is `active`; a live session whose active account a prepared hold
 * masks is the retryable `temporarily_unavailable`.
 */
export async function readWebSession(db: UtsDb, handleHash: Uint8Array): Promise<WebSessionRead> {
  const state = await webSessionState(db, handleHash);
  if (state === undefined || !state.sessionLive) return { outcome: 'invalid_session' };
  if (state.accountActive) return { outcome: 'active', session: state.session };
  if (state.accountHeld) return { outcome: 'temporarily_unavailable' };
  return { outcome: 'invalid_session' };
}
