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

export async function lockSelectedOrgAuthority(tx: UtsDb, subject: string, orgId: string) {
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

/**
 * Whether `proof` names the organization's current active connection and the account's active
 * membership, under the authority lock the caller holds.
 */
async function selectedOrgSsoProof(
  tx: UtsDb,
  subject: string,
  orgId: string,
  proof: { connection: string | null; organization: string | null; activation: string | null }
): Promise<boolean> {
  if (proof.connection === null || proof.organization === null || proof.activation === null) {
    return false;
  }
  const [current] = await tx
    .select({ id: ssoConnections.id })
    .from(ssoConnections)
    .innerJoin(orgMemberships, eq(orgMemberships.orgId, ssoConnections.orgId))
    .innerJoin(accounts, eq(accounts.id, orgMemberships.accountId))
    .where(
      and(
        eq(ssoConnections.orgId, orgId),
        eq(ssoConnections.workosConnectionId, proof.connection),
        eq(ssoConnections.workosOrganizationId, proof.organization),
        eq(ssoConnections.selectedSsoActivation, proof.activation),
        eq(ssoConnections.status, 'active'),
        eq(orgMemberships.accountId, subject),
        eq(orgMemberships.status, 'active'),
        eq(accounts.status, 'active')
      )
    )
    .for('share', { noWait: true });
  return current !== undefined;
}

/**
 * Whether the selected organization still permits the account, under one lock. An organization
 * that requires SSO needs the proof to match its current connection; any other organization needs
 * an active membership.
 */
export async function selectedOrgAuthorityIsCurrent(
  tx: UtsDb,
  subject: string,
  orgId: string,
  proof: { connection: string | null; organization: string | null; activation: string | null }
): Promise<boolean> {
  const requirement = await selectedOrgSsoRequirement(tx, subject, orgId);
  if (requirement === 'not_member') return false;
  if (requirement === 'open') return true;
  return await selectedOrgSsoProof(tx, subject, orgId, proof);
}

/**
 * The selected organization's SSO requirement for an active member, under one lock. A missing or
 * inactive membership is `not_member`; any other organization is `open` unless its policy requires
 * SSO. Callers that enforce SSO then verify the session's proof against the current connection.
 */
export async function selectedOrgSsoRequirement(
  tx: UtsDb,
  subject: string,
  orgId: string
): Promise<'not_member' | 'open' | 'required'> {
  await lockSelectedOrgAuthority(tx, subject, orgId);
  const [member] = await tx
    .select({ accountId: orgMemberships.accountId })
    .from(orgMemberships)
    .innerJoin(accounts, eq(accounts.id, orgMemberships.accountId))
    .where(
      and(
        eq(orgMemberships.orgId, orgId),
        eq(orgMemberships.accountId, subject),
        eq(orgMemberships.status, 'active'),
        eq(accounts.status, 'active')
      )
    )
    .for('share', { noWait: true });
  if (member === undefined) return 'not_member';
  const [policy] = await tx
    .select({ enforcement: orgSsoPolicies.enforcement })
    .from(orgSsoPolicies)
    .where(eq(orgSsoPolicies.orgId, orgId));
  return policy?.enforcement === 'required' ? 'required' : 'open';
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

export async function selectedOrgSsoIsCurrent(
  tx: UtsDb,
  subject: string | null,
  orgId: string | null,
  connection: string | null,
  workosOrg: string | null,
  activation: string | null
): Promise<boolean> {
  if (subject === null || orgId === null) return false;
  await lockSelectedOrgAuthority(tx, subject, orgId);
  return await selectedOrgSsoProof(tx, subject, orgId, {
    connection,
    organization: workosOrg,
    activation,
  });
}

/**
 * Whether a browser session admits the account to the selected organization, under its authority
 * lock. An organization that does not require SSO admits the member on the caller's membership
 * check alone; a required one admits only a session whose SSO proof names the organization's
 * current active connection, so an SSO sign-in for another organization does not count.
 */
export async function browserSessionSatisfiesOrgSso(
  tx: UtsDb,
  browserSessionId: string,
  subject: string,
  orgId: string
): Promise<boolean> {
  await lockSelectedOrgAuthority(tx, subject, orgId);
  const [policy] = await tx
    .select({ enforcement: orgSsoPolicies.enforcement })
    .from(orgSsoPolicies)
    .where(eq(orgSsoPolicies.orgId, orgId));
  if (policy?.enforcement !== 'required') return true;
  const connection = alias(ssoConnections, 'sso_connection');
  const [proof] = await tx
    .select({ id: connection.id })
    .from(browserSessions)
    .innerJoin(
      connection,
      and(
        eq(connection.orgId, orgId),
        eq(connection.workosConnectionId, browserSessions.ssoConnectionId),
        eq(connection.workosOrganizationId, browserSessions.ssoOrganizationId),
        eq(connection.selectedSsoActivation, browserSessions.selectedSsoActivation),
        eq(connection.status, 'active')
      )
    )
    .where(
      and(
        eq(browserSessions.id, browserSessionId),
        eq(browserSessions.accountId, subject),
        eq(browserSessions.status, 'active'),
        sql`now() < least(${browserSessions.expiresAt}, ${browserSessions.idleExpiresAt})`
      )
    )
    .for('share', { of: connection, noWait: true });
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
