import { and, eq, gt, lt, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import { accounts, browserSessions } from '../db/schema';
import {
  browserSessionProofMatches,
  type OrgAuthority,
  type OrgAuthorityAnswer,
} from '../sso-authority/ports';
import {
  orgAuthorityUnavailable,
  selectedOrgSsoFromBrowser,
  selectedOrgSsoRequirement,
  subjectAuthorityHeld,
} from '../subjects/selected-sso';
import {
  browserSessionIdleInterval,
  browserSessionTouchInterval,
  byteaParameter,
  subjectNotRevoked,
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
 * session signed in through, resolved before the transaction; a
 * session whose stored proof no longer names it reads as ended, so a disabled or rotated
 * connection stops admitting its sessions. A caller that did not resolve it leaves it out.
 */
export type IssuerSessionRead = { renew?: boolean; sessionSso?: OrgAuthority | null };

export async function readIssuerBrowserSession(
  tx: UtsDb,
  tokenHash: Uint8Array,
  selected?: SelectedOrganizationSession,
  authority: OrgAuthorityAnswer | null = null,
  { renew = true, sessionSso }: IssuerSessionRead = {}
) {
  const selectedOrganizationId = selected?.organizationId;
  const match = and(
    eq(browserSessions.tokenHash, byteaParameter(tokenHash)),
    eq(browserSessions.status, 'active'),
    gt(browserSessions.idleExpiresAt, sql`now()`),
    gt(browserSessions.expiresAt, sql`now()`),
    // A session committed while a revocation of its subject ran is dated before the cut-off.
    subjectNotRevoked(tx, browserSessions.accountId, browserSessions.createdAt)
  );
  if (selectedOrganizationId !== undefined) {
    const [candidate] = await tx
      .select({ subject: browserSessions.accountId })
      .from(browserSessions)
      .where(match);
    if (!candidate) return null;
    if (await subjectAuthorityHeld(tx, candidate.subject)) orgAuthorityUnavailable();
  }
  const [live] = await tx
    .select({
      sessionId: browserSessions.id,
      accountId: browserSessions.accountId,
      primaryEmail: accounts.primaryEmail,
      authTime: browserSessions.authTime,
      amr: browserSessions.amr,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      refresh: sql<boolean>`${browserSessions.lastSeenAt} < now() - interval '5 minutes'`,
      hasHandle: sql<boolean>`${browserSessions.handleHash} is not null`,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(and(match, eq(accounts.status, 'active')));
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
    amr: live.amr,
    hasHandle: live.hasHandle,
    ssoConnectionId: live.ssoConnectionId,
    ssoOrganizationId: live.ssoOrganizationId,
  };
}
