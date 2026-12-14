import { BOT_LAUNCH_PURPOSES, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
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
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import {
  authorityAnswerFenced,
  authorityForBoundRow,
  orgAuthorityIsMember,
  orgAuthorityRole,
  selectedOrgAuthorityIsCurrent,
  subjectAuthorityHeld,
} from '../subjects/selected-sso';

const grants = alias(workflowGrants, 'grant_row');

export async function lockBotRuntime(tx: UtsDb, environment: string, id: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('bot_runtime:' || ${environment} || ':' || ${id}::uuid::text, 0))`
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

export async function botRuntimeSource(
  tx: UtsDb,
  environment: string,
  grantId: string,
  launchScope: string,
  authority: OrgAuthorityAnswer | null
) {
  const binding = Object.entries(BOT_LAUNCH_PURPOSES).find(([scope]) => scope === launchScope);
  if (binding === undefined) return null;
  const [, purpose] = binding;
  const identity = and(
    eq(grants.id, grantId),
    eq(grants.requestingWorkload, 'web'),
    eq(grants.status, 'active')
  );
  const [candidate] = await tx
    .select({ organizationId: grants.orgId })
    .from(grants)
    .where(identity);
  if (candidate === undefined) return null;
  const [source] = await tx
    .select({
      subject: grants.accountId,
      organizationId: grants.orgId,
      purpose: grants.purpose,
      target: workSources.target,
      ssoConnectionId: workSources.ssoConnectionId,
      ssoOrganizationId: workSources.ssoOrganizationId,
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
        eq(accounts.status, 'active'),
        or(isNull(accounts.revokedBefore), sql`${accounts.revokedBefore} < ${grants.createdAt}`),
        notExists(
          tx
            .select()
            .from(revocations)
            .where(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, accounts.id),
                sql`${revocations.revokedBefore} >= ${grants.createdAt}`
              )
            )
        )
      )
    )
    .for('share', { of: grants });
  if (source === undefined) return null;
  authorityForBoundRow(source.organizationId, authority);
  // This read feeds minting (lease registration and live-lease token issue), so take the shared
  // subject lock and refuse a prepared hold before the version check: the grant-row `FOR SHARE`
  // alone does not block a writer that only inserts a hold or a subject operation.
  if (await subjectAuthorityHeld(tx, source.subject)) return null;
  if (
    source.organizationId !== null &&
    (await authorityAnswerFenced(tx, source.subject, authority))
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

export async function liveBotRuntimeLease(
  tx: UtsDb,
  environment: string,
  id: string,
  authority: OrgAuthorityAnswer | null
) {
  const pepperGeneration = await lockRuntimePepper(tx, environment);
  if (pepperGeneration === null) return null;
  const [lease] = await tx
    .select({
      grantId: leases.workGrantId,
      scope: leases.launchScope,
      issuedAt: leases.launchIssuedAt,
      deadline: leases.deadline,
    })
    .from(leases)
    .where(
      and(
        eq(leases.id, id),
        eq(leases.environment, environment),
        eq(leases.pepperGeneration, pepperGeneration),
        isNull(leases.revokedAt),
        gt(leases.deadline, sql`clock_timestamp()`),
        isNull(leases.automationSource),
        notExists(tx.select().from(revokedKeys).where(eq(revokedKeys.kid, leases.launchKid)))
      )
    )
    .for('share');
  if (lease === undefined) return null;
  const source = await botRuntimeSource(tx, environment, lease.grantId, lease.scope, authority);
  if (source === null) return null;
  const [live] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.id, source.subject),
        or(
          isNull(accounts.revokedBefore),
          sql`${accounts.revokedBefore} < ${lease.issuedAt}::timestamptz`
        ),
        notExists(
          tx
            .select()
            .from(revocations)
            .where(
              and(
                eq(revocations.kind, 'subject'),
                eq(revocations.subjectId, accounts.id),
                sql`${revocations.revokedBefore} >= ${lease.issuedAt}::timestamptz`
              )
            )
        )
      )
    );
  if (live === undefined) return null;
  return { ...source, grantId: lease.grantId, deadline: lease.deadline, pepperGeneration };
}
