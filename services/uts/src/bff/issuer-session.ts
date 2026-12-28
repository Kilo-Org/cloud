import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { advisoryTryLockSharedSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions } from '../db/schema';
import {
  browserSessionProofMatches,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import { browserSessionLivenessSql } from '../subjects/predicates';
import {
  authorityAnswerVersion,
  authorityFenceSql,
  orgAuthorityUnavailable,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
} from '../subjects/selected-sso';
import {
  BROWSER_SESSION_TOUCH_SECONDS,
  browserSessionIdleInterval,
  browserSessionTouchInterval,
  byteaParameter,
} from './session-queries';

/**
 * The selected organization the request names. `requireSso` makes the SSO proof unconditional
 * (mobile and MCP selected-org scopes); without it the organization's own policy decides, and a
 * non-SSO organization accepts any live session with an active membership.
 */
export type SelectedOrganizationSession = { organizationId: string; requireSso: boolean };

/**
 * Renews a live session the reader has not seen for five minutes. The predicates keep a session
 * revived only while it is still active and unexpired, so a concurrent revocation is never
 * overwritten by a renewal read before it.
 */
export async function touchLiveSession(
  tx: UtsDb,
  session: { id: string; refresh: boolean }
): Promise<void> {
  if (!session.refresh) return;
  const b = browserSessions;
  await tx
    .update(b)
    .set({
      lastSeenAt: sql`now()`,
      idleExpiresAt: sql`least(${b.expiresAt}, now() + ${browserSessionIdleInterval})`,
    })
    .where(
      and(
        eq(b.id, session.id),
        eq(b.status, 'active'),
        gt(b.expiresAt, sql`now()`),
        gt(b.idleExpiresAt, sql`now()`),
        lt(b.lastSeenAt, sql`now() - ${browserSessionTouchInterval}`)
      )
    );
}

/**
 * How a read treats the session beyond finding it. `renew: false` is for a passive read (a
 * cross-site top-level GET of a page): it never extends the idle deadline, which only an
 * origin-checked request may do. `sessionSso` is the live authority of the WorkOS connection the
 * session signed in through, resolved before the transaction; a session whose stored proof no
 * longer names it reads as ended, so a disabled or rotated connection stops admitting its
 * sessions. A caller that did not resolve it leaves it out, which skips the stored-proof
 * connection check. Passing `null` or an authority with `kind: 'unavailable'` instead means the
 * connection's live authority was not proven: an SSO-backed browser session then rejects with a
 * retryable `IdentityStoreError` rather than reading as absent or ended, so the caller retries.
 */
export type IssuerSessionRead = { renew?: boolean; sessionSso?: OrgAuthority | null };

type IssuerSessionRow = {
  sessionId: string;
  accountId: string;
  primaryEmail: string;
  authTime: string;
  provenAuthTime: string | null;
  amr: typeof browserSessions.$inferSelect.amr;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
  refresh: boolean;
  hasHandle: boolean;
};

type SelectedIssuerSessionRow = {
  fenced: boolean;
  session_id: string | null;
  account_id: string | null;
  primary_email: string | null;
  auth_time: string | null;
  proven_auth_time: string | null;
  amr: typeof browserSessions.$inferSelect.amr | null;
  sso_connection_id: string | null;
  sso_organization_id: string | null;
  refresh: boolean | null;
  has_handle: boolean | null;
};

// The live-session match as compact raw SQL with only the token hash bound, so repeated reads do
// not rebuild a Drizzle expression tree per request. It is the shared session-liveness predicate
// over `browser_sessions.account_id`/`created_at`, matching the candidate lookup and live snapshot.
const liveSessionMatchSql = new PgDialect().sqlToQuery(
  browserSessionLivenessSql({
    status: sql`uts.browser_sessions.status`,
    idleExpiresAt: sql`uts.browser_sessions.idle_expires_at`,
    expiresAt: sql`uts.browser_sessions.expires_at`,
    accountId: sql`uts.browser_sessions.account_id`,
    issuedAt: sql`uts.browser_sessions.created_at`,
  })
).sql;
const liveSessionMatchAfterToken = `
          and ${liveSessionMatchSql}`;
const liveSessionMatchPrefix = sql.raw(`(uts.browser_sessions.token_hash = `);
const liveSessionMatchSuffix = sql.raw(`${liveSessionMatchAfterToken})`);

const selectedSnapshotBody = `
      SELECT
        fence.fenced,
        live.session_id,
        live.account_id,
        live.primary_email,
        live.auth_time,
        live.proven_auth_time,
        live.amr,
        live.sso_connection_id,
        live.sso_organization_id,
        live.refresh,
        live.has_handle
      FROM fence
      LEFT JOIN LATERAL (
        SELECT
          uts.browser_sessions.id AS session_id,
          uts.browser_sessions.account_id AS account_id,
          uts.accounts.primary_email AS primary_email,
          uts.browser_sessions.auth_time::text AS auth_time,
          uts.browser_sessions.proven_auth_time::text AS proven_auth_time,
          uts.browser_sessions.amr::text[] AS amr,
          uts.browser_sessions.sso_connection_id AS sso_connection_id,
          uts.browser_sessions.sso_organization_id AS sso_organization_id,
          (uts.browser_sessions.last_seen_at < now() - make_interval(secs => ${BROWSER_SESSION_TOUCH_SECONDS})) AS refresh,
          (uts.browser_sessions.handle_hash is not null) AS has_handle
        FROM uts.browser_sessions
        INNER JOIN uts.accounts ON uts.accounts.id = uts.browser_sessions.account_id
        WHERE (uts.browser_sessions.token_hash = `;
const selectedSnapshotAfterToken = sql.raw(`${liveSessionMatchAfterToken})
          and uts.accounts.status = 'active'
        LIMIT 1
      ) AS live ON true`);

export async function readIssuerBrowserSession(
  tx: UtsDb,
  tokenHash: Uint8Array,
  selected?: SelectedOrganizationSession,
  authority: OrgAuthorityAnswer | null = null,
  { renew = true, sessionSso }: IssuerSessionRead = {}
) {
  const selectedOrganizationId = selected?.organizationId;
  const match = sql`${liveSessionMatchPrefix}${byteaParameter(tokenHash)}${liveSessionMatchSuffix}`;
  let live: IssuerSessionRow | undefined;
  if (selectedOrganizationId !== undefined) {
    // The candidate lookup acquires the shared subject lock in the same statement. A contended
    // lock refuses retryably without reading holds or accounts.
    const [candidate] = await tx
      .select({
        subject: browserSessions.accountId,
        locked: sql<boolean>`${advisoryTryLockSharedSql('subject', sql`${browserSessions.accountId}::text`)}`,
      })
      .from(browserSessions)
      .where(match);
    if (!candidate) return null;
    if (!candidate.locked) orgAuthorityUnavailable();
    // The fence probe and live snapshot run in one second statement so PostgreSQL's READ
    // COMMITTED snapshot sees both strictly after the shared lock is held. The fence is evaluated
    // even when the joined account is blocked, because a prepared hold stays retryable.
    const token = byteaParameter(tokenHash);
    const fenceVersion = authorityAnswerVersion(authority);
    const { rows } = await tx.execute<SelectedIssuerSessionRow>(sql`
      WITH fence AS (
        SELECT (${authorityFenceSql(candidate.subject, fenceVersion)}) AS fenced)${sql.raw(
          selectedSnapshotBody
        )}${token}${selectedSnapshotAfterToken}
    `);
    const row = rows[0];
    if (row?.fenced === true) orgAuthorityUnavailable();
    if (
      row === undefined ||
      row.session_id === null ||
      row.account_id === null ||
      row.primary_email === null ||
      row.auth_time === null ||
      row.amr === null
    )
      return null;
    live = {
      sessionId: row.session_id,
      accountId: row.account_id,
      primaryEmail: row.primary_email,
      authTime: row.auth_time,
      provenAuthTime: row.proven_auth_time,
      amr: row.amr,
      ssoConnectionId: row.sso_connection_id,
      ssoOrganizationId: row.sso_organization_id,
      refresh: row.refresh ?? false,
      hasHandle: row.has_handle ?? false,
    };
  } else {
    const [row] = await tx
      .select({
        sessionId: browserSessions.id,
        accountId: browserSessions.accountId,
        primaryEmail: accounts.primaryEmail,
        authTime: browserSessions.authTime,
        provenAuthTime: browserSessions.provenAuthTime,
        amr: browserSessions.amr,
        ssoConnectionId: browserSessions.ssoConnectionId,
        ssoOrganizationId: browserSessions.ssoOrganizationId,
        refresh: sql<boolean>`${browserSessions.lastSeenAt} < now() - ${browserSessionTouchInterval}`,
        hasHandle: sql<boolean>`${browserSessions.handleHash} is not null`,
      })
      .from(browserSessions)
      .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
      .where(and(match, eq(accounts.status, 'active')));
    live = row;
  }
  if (!live) return null;
  if (live.ssoConnectionId !== null && sessionSso !== undefined) {
    // The pre-read saw no proof (null) or the live read failed: neither proves the connection.
    if (sessionSso === null || sessionSso.kind === 'unavailable') orgAuthorityUnavailable();
    if (!browserSessionProofMatches(sessionSso, live)) return null;
  }
  if (renew) await touchLiveSession(tx, { id: live.sessionId, refresh: live.refresh });
  const authTime = new Date(live.authTime);
  if (selected !== undefined) {
    const requirement = selectedOrgSsoRequirement(authority);
    if (requirement === 'not_member') return null;
    if (
      (selected.requireSso || requirement === 'required') &&
      (await selectedOrgSsoFromBrowser(
        tx,
        authority,
        live.sessionId,
        live.accountId,
        authTime.toISOString(),
        selected.organizationId
      )) === null
    )
      return null;
  }
  return {
    sessionId: live.sessionId,
    accountId: live.accountId,
    primaryEmail: live.primaryEmail,
    authTime,
    provenAuthTime: live.provenAuthTime === null ? null : new Date(live.provenAuthTime),
    amr: live.amr,
    hasHandle: live.hasHandle,
    ssoConnectionId: live.ssoConnectionId,
    ssoOrganizationId: live.ssoOrganizationId,
  };
}
