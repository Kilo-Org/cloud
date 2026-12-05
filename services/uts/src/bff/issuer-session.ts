import { and, eq, gt, lt, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, authorityHolds, browserSessions } from '../db/schema';
import { selectedOrgSsoFromBrowser } from '../subjects/selected-sso';
import { byteaParameter } from './session-queries';

export async function readIssuerBrowserSession(
  tx: UtsDb,
  tokenHash: Uint8Array,
  selectedOrganizationId?: string
) {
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
      authTime: browserSessions.authTime,
      amr: browserSessions.amr,
      ssoConnectionId: browserSessions.ssoConnectionId,
      ssoOrganizationId: browserSessions.ssoOrganizationId,
      refresh: sql<boolean>`${browserSessions.lastSeenAt} < now() - interval '5 minutes'`,
    })
    .from(browserSessions)
    .innerJoin(accounts, eq(accounts.id, browserSessions.accountId))
    .where(and(match, eq(accounts.status, 'active')));
  if (!live) return null;
  if (live.refresh) {
    await tx
      .update(browserSessions)
      .set({
        lastSeenAt: sql`now()`,
        idleExpiresAt: sql`least(${browserSessions.expiresAt}, now() + interval '14 days')`,
      })
      .where(
        and(
          eq(browserSessions.id, live.sessionId),
          lt(browserSessions.lastSeenAt, sql`now() - interval '5 minutes'`)
        )
      );
  }
  const authTime = new Date(live.authTime);
  if (
    selectedOrganizationId !== undefined &&
    !(await selectedOrgSsoFromBrowser(
      tx,
      live.sessionId,
      live.accountId,
      selectedOrganizationId,
      authTime.toISOString()
    ))
  )
    return null;
  return {
    sessionId: live.sessionId,
    accountId: live.accountId,
    authTime,
    amr: live.amr,
    ssoConnectionId: live.ssoConnectionId,
    ssoOrganizationId: live.ssoOrganizationId,
  };
}
