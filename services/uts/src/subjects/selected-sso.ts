import { and, eq, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  browserSessions,
  orgMemberships,
  ssoConnections,
  webOrganizationAuthorityHolds,
} from '../db/schema';
import { tryLockOrganizationAuthorityShared } from './authority-locks';

export async function organizationAuthorityUnheld(tx: UtsDb, orgId: string | null) {
  if (orgId === null) return true;
  if (!(await tryLockOrganizationAuthorityShared(tx, orgId))) return false;
  const [hold] = await tx
    .select({ orgId: webOrganizationAuthorityHolds.orgId })
    .from(webOrganizationAuthorityHolds)
    .where(
      and(
        eq(webOrganizationAuthorityHolds.orgId, orgId),
        eq(webOrganizationAuthorityHolds.state, 'prepared')
      )
    )
    .limit(1);
  return hold === undefined;
}

function authorityChanging(): never {
  throw new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

export async function selectedOrgSsoIsCurrent(
  tx: UtsDb,
  subject: string | null,
  orgId: string | null,
  connection: string | null,
  workosOrg: string | null,
  activation: string | null
): Promise<boolean> {
  if (
    subject === null ||
    orgId === null ||
    connection === null ||
    workosOrg === null ||
    activation === null
  ) {
    return false;
  }
  const { rows } = await tx.execute<{ locked: boolean }>(sql`
    select pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${subject}::text, 0)) as locked
  `);
  if (!rows[0]?.locked || !(await organizationAuthorityUnheld(tx, orgId))) authorityChanging();
  const [hold] = await tx
    .select({ subject: authorityHolds.subject })
    .from(authorityHolds)
    .where(and(eq(authorityHolds.subject, subject), eq(authorityHolds.state, 'prepared')))
    .limit(1);
  if (hold) authorityChanging();
  const [proof] = await tx
    .select({ id: ssoConnections.id })
    .from(ssoConnections)
    .innerJoin(orgMemberships, eq(orgMemberships.orgId, ssoConnections.orgId))
    .innerJoin(accounts, eq(accounts.id, orgMemberships.accountId))
    .where(
      and(
        eq(ssoConnections.orgId, orgId),
        eq(ssoConnections.workosConnectionId, connection),
        eq(ssoConnections.workosOrganizationId, workosOrg),
        eq(ssoConnections.selectedSsoActivation, activation),
        eq(ssoConnections.status, 'active'),
        eq(orgMemberships.accountId, subject),
        eq(orgMemberships.status, 'active'),
        eq(accounts.status, 'active')
      )
    )
    .for('share', { noWait: true });
  return proof !== undefined;
}

export function orgRequirementMet(
  orgId: string | null,
  membership: string | null,
  enforcement: string | null,
  amr: readonly string[] | null
) {
  return (
    orgId === null ||
    (membership === 'active' && (enforcement !== 'required' || amr?.includes('sso') === true))
  );
}

export async function selectedOrgSsoFromBrowser(
  tx: UtsDb,
  browserSessionId: string,
  subject: string,
  orgId: string,
  authTime: string
) {
  const [proof] = await tx
    .select({
      connection: browserSessions.ssoConnectionId,
      organization: browserSessions.ssoOrganizationId,
      activation: browserSessions.selectedSsoActivation,
    })
    .from(browserSessions)
    .where(
      and(
        eq(browserSessions.id, browserSessionId),
        eq(browserSessions.accountId, subject),
        eq(browserSessions.status, 'active'),
        sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`,
        sql`date_trunc('milliseconds', ${browserSessions.authTime}) = ${authTime}::timestamptz`,
        sql`'sso' = any(${browserSessions.amr})`
      )
    )
    .for('share', { noWait: true });
  if (
    !proof ||
    proof.connection === null ||
    proof.organization === null ||
    proof.activation === null
  )
    return null;
  const { connection, organization, activation } = proof;
  return (await selectedOrgSsoIsCurrent(tx, subject, orgId, connection, organization, activation))
    ? { connection, organization, activation }
    : null;
}
