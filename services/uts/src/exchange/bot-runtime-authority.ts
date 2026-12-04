import { BOT_LAUNCH_PURPOSES, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, notExists, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import {
  accounts,
  botRuntimeDelegations as leases,
  orgMemberships,
  orgSsoPolicies,
  revocations,
  runtimeDelegationPepperGenerations as peppers,
  runtimeDelegationRevokedKeys as revokedKeys,
  ssoConnections,
  webOrganizationAuthorityHolds as holds,
  workflowGrants,
  workSources,
} from '../db/schema';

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
  launchScope: string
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
  const { organizationId } = candidate;
  if (organizationId !== null) {
    const {
      rows: [lock],
    } = await tx.execute<{ acquired: boolean }>(sql`
      select pg_try_advisory_xact_lock_shared(hashtextextended('uts.organization:' || ${organizationId}::uuid::text, 0)) as acquired
    `);
    if (!lock?.acquired) return null;
    const [hold] = await tx
      .select({ orgId: holds.orgId })
      .from(holds)
      .where(and(eq(holds.orgId, organizationId), eq(holds.state, 'prepared')))
      .limit(1);
    if (hold !== undefined) return null;
  }
  const [source] = await tx
    .select({
      subject: grants.accountId,
      organizationId: grants.orgId,
      purpose: grants.purpose,
      target: workSources.target,
      role: orgMemberships.role,
    })
    .from(grants)
    .innerJoin(workSources, eq(workSources.grantId, grants.id))
    .innerJoin(accounts, eq(accounts.id, grants.accountId))
    .leftJoin(
      orgMemberships,
      and(eq(orgMemberships.orgId, grants.orgId), eq(orgMemberships.accountId, grants.accountId))
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, grants.orgId))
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
        ),
        sql`(${grants.orgId} is null or (
        ${orgMemberships.status} = 'active' and (${orgSsoPolicies.enforcement} is distinct from 'required' or exists (
          select 1 from ${ssoConnections} where ${ssoConnections.orgId} = ${grants.orgId}
            and ${ssoConnections.status} = 'active' and ${ssoConnections.workosConnectionId} = ${workSources.ssoConnectionId}
            and ${ssoConnections.workosOrganizationId} = ${workSources.ssoOrganizationId}
        ))
      ))`
      )
    )
    .for('share', { of: grants });
  if (source === undefined) return null;
  const requirement = utsScopeEntry(launchScope)?.subjects;
  if (
    source.organizationId !== null &&
    requirement?.kind === 'org_member' &&
    requirement.roles !== 'any' &&
    (source.role === null || !requirement.roles.some(role => role === source.role))
  )
    return null;
  return {
    subject: source.subject,
    organizationId: source.organizationId,
    purpose,
    target: source.target,
  };
}

export async function liveBotRuntimeLease(tx: UtsDb, environment: string, id: string) {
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
  const source = await botRuntimeSource(tx, environment, lease.grantId, lease.scope);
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
