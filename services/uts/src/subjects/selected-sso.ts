import { KILO_API_UTS_SCOPES, KILO_CLI_CLIENT_ID } from '@kilocode/uts-contracts';
import { and, eq, exists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  browserSessions,
  orgMemberships,
  orgSsoPolicies,
  ssoConnections,
  ssoDomains,
  webOrganizationAuthorityHolds,
} from '../db/schema';
import { tryLockOrganizationAuthorityShared } from './authority-locks';

export function isCliOrgPermissionPolicy(
  clientId: string,
  orgId: string | null,
  scopes: readonly string[]
) {
  return (
    clientId === KILO_CLI_CLIENT_ID &&
    orgId !== null &&
    scopes.includes(KILO_API_UTS_SCOPES.permissionPolicyRead)
  );
}

export const CLI_ORG_PERMISSION_POLICY_SCOPE = KILO_API_UTS_SCOPES.permissionPolicyRead;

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

async function lockSelectedOrgAuthority(tx: UtsDb, subject: string, orgId: string) {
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
}

export async function selectedCliOrgAuthority(tx: UtsDb, subject: string, orgId: string) {
  await lockSelectedOrgAuthority(tx, subject, orgId);
  const membership = alias(orgMemberships, 'selected_member');
  const [member] = await tx
    .select({
      status: membership.status,
      account: accounts.status,
    })
    .from(membership)
    .innerJoin(accounts, eq(accounts.id, membership.accountId))
    .where(and(eq(membership.orgId, orgId), eq(membership.accountId, subject)))
    .for('share', { of: membership, noWait: true });
  if (member === undefined || member.status !== 'active' || member.account !== 'active') {
    return { kind: 'not_member' } as const;
  }
  const [policy] = await tx
    .select({ enforcement: orgSsoPolicies.enforcement })
    .from(orgSsoPolicies)
    .where(eq(orgSsoPolicies.orgId, orgId));
  if (policy?.enforcement !== 'required') return { kind: 'open' } as const;
  const [authority, other] = await tx
    .select({
      id: ssoConnections.id,
      connection: ssoConnections.workosConnectionId,
      organization: ssoConnections.workosOrganizationId,
      activation: ssoConnections.selectedSsoActivation,
    })
    .from(ssoConnections)
    .where(
      and(
        eq(ssoConnections.orgId, orgId),
        eq(ssoConnections.status, 'active'),
        exists(
          tx
            .select({ domain: ssoDomains.domain })
            .from(ssoDomains)
            .where(and(eq(ssoDomains.orgId, orgId), eq(ssoDomains.status, 'verified')))
        )
      )
    )
    .limit(2);
  if (!authority || other || authority.organization === null)
    return { kind: 'invalid_sso' } as const;
  return {
    kind: 'required',
    ...authority,
    organization: authority.organization,
  } as const;
}

export async function cliOrgGrantAuthorityIsCurrent(
  tx: UtsDb,
  subject: string,
  orgId: string,
  connection: string | null,
  organization: string | null,
  activation: string | null
) {
  const authority = await selectedCliOrgAuthority(tx, subject, orgId);
  if (authority.kind === 'open' && activation === null) return true;
  return (
    authority.kind === 'required' &&
    connection === authority.connection &&
    organization === authority.organization &&
    activation === authority.activation &&
    (await selectedOrgSsoIsCurrent(tx, subject, orgId, connection, organization, activation))
  );
}

export async function orgSsoRequired(tx: UtsDb, subject: string, orgId: string): Promise<boolean> {
  await lockSelectedOrgAuthority(tx, subject, orgId);
  const [policy] = await tx
    .select({ enforcement: orgSsoPolicies.enforcement })
    .from(orgSsoPolicies)
    .where(eq(orgSsoPolicies.orgId, orgId));
  return policy?.enforcement === 'required';
}

/**
 * Whether a selected organization that does not require SSO still has the account as an active
 * member. It takes the same locks a selected-SSO check does, so a membership removal cannot
 * commit between the check and the write that depends on it.
 */
export async function selectedOrgMembershipIsCurrent(
  tx: UtsDb,
  subject: string,
  orgId: string
): Promise<boolean> {
  await lockSelectedOrgAuthority(tx, subject, orgId);
  const membership = alias(orgMemberships, 'selected_member');
  const [member] = await tx
    .select({ status: membership.status, account: accounts.status })
    .from(membership)
    .innerJoin(accounts, eq(accounts.id, membership.accountId))
    .where(and(eq(membership.orgId, orgId), eq(membership.accountId, subject)))
    .for('share', { of: membership, noWait: true });
  return member?.status === 'active' && member.account === 'active';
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
  await lockSelectedOrgAuthority(tx, subject, orgId);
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
