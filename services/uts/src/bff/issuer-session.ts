import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, authorityHolds, browserSessions } from '../db/schema';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { selectedOrgSsoFromBrowser, selectedOrgSsoRequirement } from '../subjects/selected-sso';
import { byteaParameter } from './session-queries';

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
      idleExpiresAt: sql`least(${b.expiresAt}, now() + interval '14 days')`,
    })
    .where(
      and(
        eq(b.id, session.id),
        eq(b.status, 'active'),
        gt(b.expiresAt, sql`now()`),
        gt(b.idleExpiresAt, sql`now()`),
        lt(b.lastSeenAt, sql`now() - interval '5 minutes'`)
      )
    );
}

export async function readIssuerBrowserSession(
  tx: UtsDb,
  tokenHash: Uint8Array,
  selected?: SelectedOrganizationSession,
  authority: OrgAuthorityAnswer | null = null
) {
  const selectedOrganizationId = selected?.organizationId;
  const match = and(
    eq(browserSessions.tokenHash, byteaParameter(tokenHash)),
    eq(browserSessions.status, 'active'),
    gt(browserSessions.idleExpiresAt, sql`now()`),
    gt(browserSessions.expiresAt, sql`now()`)
  );
  if (selectedOrganizationId !== undefined) {
    const [candidate] = await tx
      .select({ subject: browserSessions.accountId })
      .from(browserSessions)
      .where(match);
    if (!candidate) return null;
    const {
      rows: [lock],
    } = await tx.execute<{ acquired: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${candidate.subject}::text, 0)) AS acquired`);
    const [hold] = lock.acquired
      ? await tx
          .select({ subject: authorityHolds.subject })
          .from(authorityHolds)
          .where(
            and(eq(authorityHolds.subject, candidate.subject), eq(authorityHolds.state, 'prepared'))
          )
          .limit(1)
      : [];
    if (!lock.acquired || hold) {
      throw new IdentityStoreError('retryable', {
        sqlState: '40001',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
    }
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
  await touchLiveSession(tx, { id: live.sessionId, refresh: live.refresh });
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
