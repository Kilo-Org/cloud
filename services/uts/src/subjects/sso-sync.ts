import { and, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  auditEvents,
  orgSsoPolicies,
  ssoConnections,
  ssoDomains,
  subjectOperations,
  webOrganizationAuthorityDomains,
  webOrganizationAuthorityHolds,
} from '../db/schema';
import { lockOrganizationAuthority, ssoDomainLockKey } from './authority-locks';

type SsoSync = {
  environment: string;
  operationId: string;
  orgId: string;
  workosOrganizationId: string;
  workosConnectionIds: readonly string[];
  verifiedDomains: readonly string[];
  enforcement: typeof orgSsoPolicies.$inferSelect.enforcement;
  actor: string;
  workload: string;
  sourceVersion: number;
};

export class AuthorityConflict extends Error {
  constructor(readonly conflict: 'domain_conflict' | 'connection_conflict') {
    super(conflict);
  }
}

export function invalidAuthorityInput(): never {
  throw new IdentityStoreError('permanent', {
    sqlState: '22023',
    table: undefined,
    constraint: undefined,
    systemCode: undefined,
  });
}

export async function lockOrganizationDomains(
  tx: UtsDb,
  orgId: string,
  incoming: readonly string[]
) {
  await lockOrganizationAuthority(tx, orgId);
  // PostgreSQL evaluates the lock expression after sorting, since it is not a sort key.
  const { rows } = await tx.execute<{ domain: string }>(sql`
    select domain, pg_advisory_xact_lock(${ssoDomainLockKey(sql`domain`)})
    from (
      select domain from unnest(${sql.param(incoming)}::text[]) as domains(domain)
      union
      select ${ssoDomains.domain} from ${ssoDomains}
      where ${ssoDomains.orgId} = ${orgId} and ${ssoDomains.status} = 'verified'
    ) as candidates
    order by domain
  `);
  return rows.map(({ domain }) => domain);
}

export async function writeSsoReceipt(
  tx: UtsDb,
  operationId: string,
  orgId: string,
  version: string
) {
  await tx.execute(sql`
    insert into ${subjectOperations} (operation_id, operation, target, source_version, expires_at)
    values (${operationId}, 'sso_organization_sync', ${orgId}::uuid::text, ${version}, now() + interval '7 days')
  `);
}

export async function ssoReceiptExists(tx: UtsDb, operationId: string, orgId: string | null) {
  const [receipt] = await tx
    .select({ operation: subjectOperations.operation, target: subjectOperations.target })
    .from(subjectOperations)
    .where(eq(subjectOperations.operationId, operationId));
  if (!receipt) return false;
  if (
    orgId !== null &&
    (receipt.operation !== 'sso_organization_sync' || receipt.target !== orgId.toLowerCase())
  ) {
    invalidAuthorityInput();
  }
  return true;
}

export async function syncSsoRows(
  tx: UtsDb,
  input: SsoSync
): Promise<'applied' | 'already_applied'> {
  const {
    orgId,
    operationId,
    sourceVersion,
    enforcement,
    workosConnectionIds,
    verifiedDomains,
    workosOrganizationId,
  } = input;
  if (await ssoReceiptExists(tx, operationId, orgId)) return 'already_applied';
  const [policy] = await tx
    .select({ version: orgSsoPolicies.eventVersion })
    .from(orgSsoPolicies)
    .where(eq(orgSsoPolicies.orgId, orgId));
  let changed = 0;
  if (!policy || BigInt(policy.version) <= BigInt(sourceVersion)) {
    const [existingConnection] = await tx
      .select({ id: ssoConnections.id })
      .from(ssoConnections)
      .where(
        and(
          inArray(ssoConnections.workosConnectionId, workosConnectionIds),
          ne(ssoConnections.orgId, orgId),
          eq(ssoConnections.status, 'active')
        )
      )
      .limit(1);
    if (existingConnection) throw new AuthorityConflict('connection_conflict');
    const [existingDomain] = await tx
      .select({ id: ssoDomains.id })
      .from(ssoDomains)
      .where(
        and(
          inArray(ssoDomains.domain, verifiedDomains),
          ne(ssoDomains.orgId, orgId),
          eq(ssoDomains.status, 'verified')
        )
      )
      .limit(1);
    if (existingDomain) throw new AuthorityConflict('domain_conflict');
    changed +=
      (
        await tx.execute(sql`
      insert into ${orgSsoPolicies} (org_id, enforcement, event_version)
      values (${orgId}, ${enforcement}, ${sourceVersion})
      on conflict (org_id) do update set enforcement = excluded.enforcement,
        event_version = excluded.event_version, updated_at = now()
      where ${orgSsoPolicies.enforcement} <> excluded.enforcement
        or ${orgSsoPolicies.eventVersion} <> excluded.event_version
    `)
      ).rowCount ?? 0;
    changed +=
      (
        await tx.execute(sql`
      insert into ${ssoConnections} (org_id, workos_connection_id, workos_organization_id)
      select ${orgId}::uuid, connection, ${workosOrganizationId}::text
      from unnest(${sql.param(workosConnectionIds)}::text[]) as sent(connection)
      order by connection
      on conflict (workos_connection_id) do update set org_id = excluded.org_id,
        workos_organization_id = excluded.workos_organization_id, status = 'active', updated_at = now()
      where (${ssoConnections.orgId} = excluded.org_id or ${ssoConnections.status} <> 'active')
        and (${ssoConnections.orgId} <> excluded.org_id
          or ${ssoConnections.workosOrganizationId} is distinct from excluded.workos_organization_id
          or ${ssoConnections.status} <> 'active')
    `)
      ).rowCount ?? 0;
    const connections = await tx
      .select({ id: ssoConnections.id })
      .from(ssoConnections)
      .where(
        and(
          eq(ssoConnections.orgId, orgId),
          eq(ssoConnections.status, 'active'),
          inArray(ssoConnections.workosConnectionId, workosConnectionIds)
        )
      );
    if (connections.length !== new Set(workosConnectionIds).size)
      throw new AuthorityConflict('connection_conflict');
    changed +=
      (
        await tx
          .update(ssoConnections)
          .set({ status: 'inactive', updatedAt: sql`now()` })
          .where(
            and(
              eq(ssoConnections.orgId, orgId),
              eq(ssoConnections.status, 'active'),
              sql`${ssoConnections.workosConnectionId} <> all(${sql.param(workosConnectionIds)}::text[])`
            )
          )
      ).rowCount ?? 0;
    changed +=
      (
        await tx
          .delete(ssoDomains)
          .where(
            and(
              eq(ssoDomains.orgId, orgId),
              or(
                ne(ssoDomains.status, 'verified'),
                sql`${ssoDomains.domain} <> all(${sql.param(verifiedDomains)}::text[])`
              )
            )
          )
      ).rowCount ?? 0;
    changed +=
      (
        await tx.execute(sql`
      insert into ${ssoDomains} (org_id, domain, status, verified_at)
      select ${orgId}::uuid, domain, 'verified', now()
      from unnest(${sql.param(verifiedDomains)}::text[]) as sent(domain)
      order by domain on conflict do nothing
    `)
      ).rowCount ?? 0;
    const domains = await tx
      .select({ id: ssoDomains.id })
      .from(ssoDomains)
      .where(
        and(
          eq(ssoDomains.orgId, orgId),
          eq(ssoDomains.status, 'verified'),
          inArray(ssoDomains.domain, verifiedDomains)
        )
      );
    if (domains.length !== new Set(verifiedDomains).size)
      throw new AuthorityConflict('domain_conflict');
  }
  if (changed !== 0) {
    const eventId = crypto.randomUUID();
    const eventType = 'ai.kilo.uts.sso_organization.synced';
    const data = {
      classUid: 3001,
      activityId: 99,
      outcome: 'success',
      actor: { kind: 'workload', id: input.workload },
      attributes: {
        operationId: operationId.toLowerCase(),
        org: orgId.toLowerCase(),
        enforcement,
        connections: workosConnectionIds.length,
        domains: verifiedDomains.length,
        requestedBy: input.actor,
        sourceVersion,
      },
    };
    await tx.execute(sql`
      insert into ${auditEvents} (event_id, event_type, account_id, event)
      values (${eventId}, ${eventType}, null, jsonb_build_object(
        'specversion', '1.0', 'id', ${eventId}::uuid, 'source', ${`kilo:uts:${input.environment}`}::text,
        'type', ${eventType}::text, 'time', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'datacontenttype', 'application/json', 'data', ${JSON.stringify(data)}::jsonb))
    `);
  }
  await writeSsoReceipt(tx, operationId, orgId, String(sourceVersion));
  return changed === 0 ? 'already_applied' : 'applied';
}

export async function syncSsoOrganization(store: IdentityStore, input: SsoSync) {
  try {
    return await store.transaction(async tx => {
      const domains = await lockOrganizationDomains(tx, input.orgId, input.verifiedDomains);
      const [hold] = await tx
        .select({ id: webOrganizationAuthorityHolds.intentId })
        .from(webOrganizationAuthorityHolds)
        .where(
          and(
            eq(webOrganizationAuthorityHolds.orgId, input.orgId),
            eq(webOrganizationAuthorityHolds.state, 'prepared')
          )
        )
        .limit(1);
      const [domain] = await tx
        .select({ domain: webOrganizationAuthorityDomains.domain })
        .from(webOrganizationAuthorityDomains)
        .where(inArray(webOrganizationAuthorityDomains.domain, domains))
        .limit(1);
      if (hold || domain) throw new AuthorityConflict('domain_conflict');
      return { outcome: await syncSsoRows(tx, input), feedEntries: [] };
    });
  } catch (error) {
    if (error instanceof AuthorityConflict)
      return { outcome: 'retry_later' as const, error: error.conflict };
    throw error;
  }
}
