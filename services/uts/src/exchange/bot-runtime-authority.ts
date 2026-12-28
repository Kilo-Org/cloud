import { BOT_LAUNCH_PURPOSES, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, notExists, sql, type SQL } from 'drizzle-orm';
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { advisoryLockSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';
import {
  accounts,
  botRuntimeDelegations as leases,
  revocations,
  runtimeDelegationPepperGenerations as peppers,
  runtimeDelegationRevokedKeys as revokedKeys,
  workflowGrants,
  workSources,
} from '../db/schema';
import type { OrgAuthority, OrgAuthorityAnswer } from '../sso-authority/ports';
import { preparedHoldAccountMaskSql } from '../subjects/predicates';
import {
  assertMembershipAuthorityFence,
  authorityForBoundRow,
  orgAuthorityIsMember,
  orgAuthorityRole,
  orgAuthorityUnavailable,
  originalConnectionLive,
  selectedOrgAuthorityIsCurrent,
} from '../subjects/selected-sso';
import { effectiveSsoBinding } from '../workflow-grants/effective-sso';

const grants = alias(workflowGrants, 'grant_row');
const leaseRows = alias(leases, 'lease_row');
const pepperRows = alias(peppers, 'pepper_row');

export const botRuntimeLeaseTable = leaseRows;
export const botRuntimePepperTable = pepperRows;
export const botRuntimeGrantTable = grants;

type RuntimeLeaseColumns = Record<
  'environment' | 'revokedAt' | 'deadline' | 'launchKid',
  AnyPgColumn
>;

type RuntimeAccountColumns = Record<'status' | 'id' | 'revokedBefore', AnyPgColumn>;

export function runtimeLeaseLivenessPredicates<Lease extends RuntimeLeaseColumns>(
  tx: UtsDb,
  environment: string,
  lease: Lease
): SQL[] {
  return [
    eq(lease.environment, environment),
    isNull(lease.revokedAt),
    gt(lease.deadline, sql`clock_timestamp()`),
    notExists(tx.select().from(revokedKeys).where(eq(revokedKeys.kid, lease.launchKid))),
  ];
}

export function liveRuntimeAccountPredicates<Account extends RuntimeAccountColumns>(
  tx: UtsDb,
  account: Account,
  cutoff: SQL
): SQL[] {
  const mask = preparedHoldAccountMaskSql(account.status, account.id);
  return [
    sql<boolean>`(${account.status} = 'active' OR ${mask})`,
    sql`(${account.revokedBefore} is null or ${account.revokedBefore} < ${cutoff})`,
    notExists(
      tx
        .select()
        .from(revocations)
        .where(
          and(
            eq(revocations.kind, 'subject'),
            eq(revocations.subjectId, account.id),
            sql`${revocations.revokedBefore} >= ${cutoff}`
          )
        )
    ),
  ];
}

export type BotRuntimeSourceRow = {
  subject: string;
  organizationId: string | null;
  purpose: string;
  target: string;
  ssoConnectionId: string | null;
  ssoOrganizationId: string | null;
  /** True when the row matched only because an active-began prepared hold masked the account. */
  accountHeld?: boolean;
};

type BotRuntimeLeaseRow = BotRuntimeSourceRow & {
  grantId: string;
  scope: string;
  issuedAt: string;
  deadline: string;
  pepperGeneration: number;
};

export const botRuntimeLeaseColumns = {
  subject: grants.accountId,
  organizationId: grants.orgId,
  purpose: grants.purpose,
  target: workSources.target,
  ...effectiveSsoBinding(grants),
  grantId: leaseRows.workGrantId,
  scope: leaseRows.launchScope,
  issuedAt: leaseRows.launchIssuedAt,
  deadline: leaseRows.deadline,
  pepperGeneration: pepperRows.generation,
};

export async function lockBotRuntime(tx: UtsDb, environment: string, id: string) {
  await tx.execute(
    sql`select ${advisoryLockSql('botRuntime', sql`${environment} || ':' || ${id}::uuid::text`, 'exclusive')}`
  );
}

export async function lockRuntimePepper(tx: UtsDb, environment: string) {
  const [pepper] = await tx
    .select({ generation: peppers.generation })
    .from(peppers)
    .where(eq(peppers.environment, environment))
    .for('share');
  return pepper?.generation ?? null;
}

export function authorizeBotRuntimeAuthority(
  authority: OrgAuthorityAnswer | null,
  launchScope: string,
  source: BotRuntimeSourceRow,
  sessionSso: OrgAuthority | null | undefined
) {
  const binding = Object.entries(BOT_LAUNCH_PURPOSES).find(([scope]) => scope === launchScope);
  if (binding === undefined) return null;
  const [, purpose] = binding;
  if (source.purpose !== purpose) return null;
  authorityForBoundRow(source.organizationId, authority);
  if (
    !originalConnectionLive(sessionSso, {
      connection: source.ssoConnectionId,
      organization: source.ssoOrganizationId,
    })
  )
    return null;
  if (
    source.organizationId !== null &&
    (!orgAuthorityIsMember(authority) ||
      !selectedOrgAuthorityIsCurrent(authority, {
        connection: source.ssoConnectionId,
        organization: source.ssoOrganizationId,
      }))
  )
    return null;
  const requirement = utsScopeEntry(launchScope)?.subjects;
  const role = orgAuthorityRole(authority);
  if (
    source.organizationId !== null &&
    requirement?.kind === 'org_member' &&
    requirement.roles !== 'any' &&
    (role === null || !requirement.roles.some(allowed => allowed === role))
  )
    return null;
  return {
    subject: source.subject,
    organizationId: source.organizationId,
    purpose,
    target: source.target,
  };
}

async function authorizeBotRuntimeSource(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  launchScope: string,
  source: BotRuntimeSourceRow,
  sessionSso: OrgAuthority | null | undefined
) {
  const authorized = authorizeBotRuntimeAuthority(authority, launchScope, source, sessionSso);
  if (authorized === null) return null;
  // A row selected while a prepared hold masked an active account must refuse retryably even if
  // the hold commits (permanently blocking the account) before the authority fence runs below.
  if (source.accountHeld === true) orgAuthorityUnavailable();
  // This read feeds minting (lease registration and live-lease token issue), so take the shared
  // subject lock and refuse a prepared hold before the version check: the grant-row `FOR SHARE`
  // alone does not block a writer that only inserts a hold or a subject operation. Both table
  // probes run in one statement on the fresh snapshot after the lock.
  const authorityVersion =
    source.organizationId === null || authority === null || authority.kind === 'unavailable'
      ? undefined
      : authority.authorityVersion;
  await assertMembershipAuthorityFence(tx, source.subject, authorityVersion);
  return authorized;
}

export function botRuntimeLeasePredicates(tx: UtsDb, environment: string, purpose?: string): SQL[] {
  const cutoff = sql`least(${grants.createdAt}, ${leaseRows.launchIssuedAt})`;
  return [
    ...runtimeLeaseLivenessPredicates(tx, environment, leaseRows),
    isNull(leaseRows.automationSource),
    eq(grants.requestingWorkload, 'web'),
    eq(grants.status, 'active'),
    ...(purpose === undefined ? [] : [eq(grants.purpose, purpose)]),
    sql`${leaseRows.launchScope} = any(${grants.allowedScopes})`,
    eq(workSources.environment, environment),
    eq(workSources.kind, 'installation'),
    eq(workSources.principal, 'session'),
    isNull(workSources.parentGrantId),
    ...liveRuntimeAccountPredicates(tx, accounts, cutoff),
  ];
}

export async function verifyBotRuntimeLease(
  tx: UtsDb,
  authority: OrgAuthorityAnswer | null,
  row: BotRuntimeLeaseRow,
  sessionSso?: OrgAuthority | null,
  purpose?: string
) {
  const source = await authorizeBotRuntimeSource(tx, authority, row.scope, row, sessionSso);
  if (source === null) return null;
  if (purpose !== undefined && source.purpose !== purpose) return null;
  return {
    ...source,
    grantId: row.grantId,
    deadline: row.deadline,
    pepperGeneration: row.pepperGeneration,
  };
}

export async function botRuntimeSource(
  tx: UtsDb,
  environment: string,
  grantId: string,
  launchScope: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  issuedAt?: string
) {
  const binding = Object.entries(BOT_LAUNCH_PURPOSES).find(([scope]) => scope === launchScope);
  if (binding === undefined) return null;
  const [, purpose] = binding;
  const identity = and(
    eq(grants.id, grantId),
    eq(grants.requestingWorkload, 'web'),
    eq(grants.status, 'active')
  );
  const cutoff =
    issuedAt === undefined
      ? sql`${grants.createdAt}`
      : sql`least(${grants.createdAt}, ${issuedAt}::timestamptz)`;
  const [source] = await tx
    .select({
      subject: grants.accountId,
      organizationId: grants.orgId,
      purpose: grants.purpose,
      target: workSources.target,
      ...effectiveSsoBinding(grants),
      accountHeld: preparedHoldAccountMaskSql(accounts.status, accounts.id),
    })
    .from(grants)
    .innerJoin(workSources, eq(workSources.grantId, grants.id))
    .innerJoin(accounts, eq(accounts.id, grants.accountId))
    .where(
      and(
        identity,
        eq(grants.purpose, purpose),
        eq(workSources.environment, environment),
        eq(workSources.kind, 'installation'),
        eq(workSources.principal, 'session'),
        isNull(workSources.parentGrantId),
        sql`${launchScope} = any(${grants.allowedScopes})`,
        ...liveRuntimeAccountPredicates(tx, accounts, cutoff)
      )
    )
    .for('share', { of: grants });
  if (source === undefined) return null;
  return authorizeBotRuntimeSource(tx, authority, launchScope, source, sessionSso);
}

export async function liveBotRuntimeLease(
  tx: UtsDb,
  environment: string,
  id: string,
  authority: OrgAuthorityAnswer | null,
  sessionSso?: OrgAuthority | null,
  purpose?: string
) {
  const [row] = await tx
    .select({
      ...botRuntimeLeaseColumns,
      accountHeld: preparedHoldAccountMaskSql(accounts.status, accounts.id),
    })
    .from(leaseRows)
    .innerJoin(
      pepperRows,
      and(
        eq(pepperRows.environment, environment),
        eq(pepperRows.generation, leaseRows.pepperGeneration)
      )
    )
    .innerJoin(grants, eq(grants.id, leaseRows.workGrantId))
    .innerJoin(workSources, eq(workSources.grantId, grants.id))
    .innerJoin(accounts, eq(accounts.id, grants.accountId))
    .where(and(eq(leaseRows.id, id), ...botRuntimeLeasePredicates(tx, environment, purpose)))
    .for('share', { of: [leaseRows, pepperRows, grants] });
  if (row === undefined) return null;
  return verifyBotRuntimeLease(tx, authority, row, sessionSso, purpose);
}
