import 'server-only';
import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_membership_removals,
  organization_memberships,
  organization_sso_domains,
  organizations,
  uts_web_authority_intents,
  uts_web_authority_outbox as outbox,
  uts_web_authority_versions as versions,
  uts_web_organization_authority_intents,
} from '@kilocode/db/schema';
import {
  createUtsAccountOperator,
  MembershipProjectionAnswerSchema,
  MembershipProjectionRequestSchema,
  MembershipRepairSchema,
  OrgRoleSchema,
  UTS_AUTHORITY_SCOPE,
  UTS_MEMBERSHIP_PROJECTION_LIMIT,
  UTS_MEMBERSHIP_PROJECTION_PATH,
  type MembershipProjectionAnswer,
  type MembershipProjectionRequest,
} from '@kilocode/uts-contracts';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import {
  hasPendingDeletionRequest,
  isBlockedAccount,
} from '@kilocode/web-shared/lib/user/account-status';
import { webAccountCopyEnabled } from './account-import-config';
import { drainUtsAccounts } from './account-import-drain';
import { webCopySubject } from './account-import-marker';
import { createWebAuthoritySender, pushCommittedWebAuthority } from './web-authority-drain';
import { legacyWebAuthorityEnabled } from './web-authority-events';
import {
  enqueueReconciledMembershipAuthorities,
  membershipAuthorityEvent,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from './web-authority-outbox';
import { webAuthorityTransportConfig } from './web-authority-transport';

type Transport = NonNullable<ReturnType<typeof webAuthorityTransportConfig>>;
const repairableDeadReason = 'membership_reconciliation_required';
type ProjectedMembership = Extract<
  MembershipProjectionAnswer,
  { outcome: 'active' }
>['memberships'][number];
type Projection = ReadonlyMap<string, ProjectedMembership>;
type DirectMembership = Awaited<ReturnType<typeof currentDirectMemberships>>[number];

function matchesProjection(row: DirectMembership, projection: Projection) {
  const observed = projection.get(row.id);
  return observed?.status === 'active' && observed.role === row.role;
}

async function currentDirectMemberships(
  connection: DrizzleConnection,
  subject: string,
  organizationIds: readonly string[]
) {
  const requested = sql.join(
    organizationIds.map(id => sql`${id}::uuid`),
    sql`, `
  );
  const { rows } = await connection.execute<{
    organization_id: string;
    role: string;
    blocked_at: string | null;
    blocked_reason: string | null;
    account_deletion_requested_at: string | null;
  }>(sql`
    SELECT o.id AS organization_id, m.role, u.blocked_at, u.blocked_reason, u.account_deletion_requested_at
    FROM ${organization_memberships} m
    JOIN ${kilocode_users} u ON m.kilo_user_id = u.id
    JOIN ${organizations} o ON o.id = m.organization_id
    LEFT JOIN ${organizations} parent ON parent.id = o.parent_organization_id
    WHERE u.id = ${subject} AND NOT u.is_bot AND o.id IN (${requested}) AND o.deleted_at IS NULL
      AND (${legacyWebAuthorityEnabled()} OR ${webCopySubject(sql`u.id`, sql`u.is_bot`)})
      AND (o.parent_organization_id IS NULL OR (
        parent.id IS NOT NULL AND parent.deleted_at IS NULL
        AND parent.parent_organization_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ${organization_sso_domains} d WHERE d.organization_id = o.id
        )
      ))
      AND NOT EXISTS (
        SELECT 1 FROM ${organization_membership_removals} r
        WHERE r.kilo_user_id = m.kilo_user_id AND r.organization_id = o.id
      )
      AND NOT EXISTS (SELECT 1 FROM ${uts_web_authority_intents} i WHERE i.subject = u.id)
      AND NOT EXISTS (
        SELECT 1 FROM ${uts_web_organization_authority_intents} i
        WHERE i.organization_id IN (o.id, parent.id)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${versions} v
        WHERE (v.deleted OR v.hold_required)
          AND ((v.stream = 'user' AND v.subject = u.id)
            OR (v.stream = 'organization' AND v.subject IN (o.id::text, parent.id::text)))
      )
  `);
  return rows.flatMap(row => {
    const role = OrgRoleSchema.safeParse(row.role);
    return !isBlockedAccount(row) && !hasPendingDeletionRequest(row) && role.success
      ? [{ id: row.organization_id, role: role.data }]
      : [];
  });
}

async function readProjection(
  transport: Transport,
  request: MembershipProjectionRequest,
  signal: AbortSignal
) {
  const token = await transport.mint(UTS_AUTHORITY_SCOPE);
  signal.throwIfAborted();
  const response = await fetch(new URL(UTS_MEMBERSHIP_PROJECTION_PATH, transport.issuer), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('UTS membership projection unavailable');
  }
  const answer = MembershipProjectionAnswerSchema.parse(await response.json());
  if (answer.outcome !== 'active') return answer;
  const requested = new Set(request.organization_ids);
  const projection = new Map(answer.memberships.map(row => [row.organization_id, row]));
  if (
    projection.size !== answer.memberships.length ||
    [...projection.keys()].some(id => !requested.has(id))
  )
    throw new Error('Unexpected UTS membership projection');
  return { outcome: answer.outcome, projection };
}

export async function reconcileWebOrganizationMemberships(
  userId: string,
  organizationIds: readonly string[],
  {
    transport = webAuthorityTransportConfig(),
    signal = AbortSignal.timeout(1_000),
  }: {
    transport?: Transport | null;
    signal?: AbortSignal;
  } = {}
): Promise<{ pendingOrganizationIds: string[] }> {
  let pending: DirectMembership[] = [];
  if (!webAuthorityEnabled() || !transport || organizationIds.length === 0 || signal.aborted)
    return { pendingOrganizationIds: [] };
  const copy = webAccountCopyEnabled();

  const request = MembershipProjectionRequestSchema.parse({
    subject: userId,
    organization_ids: [...new Set(organizationIds.map(id => id.toLowerCase()))].slice(
      0,
      UTS_MEMBERSHIP_PROJECTION_LIMIT
    ),
  });
  const versionKey = and(eq(versions.stream, 'user'), eq(versions.subject, userId));
  const { promise: deadline, resolve } = Promise.withResolvers<void>();
  const abort = () => resolve();
  signal.addEventListener('abort', abort, { once: true });
  try {
    await Promise.race([
      deadline,
      (async () => {
        const [observed] = await db
          .select({ value: versions.source_version })
          .from(versions)
          .where(versionKey);
        const initial = await currentDirectMemberships(db, userId, request.organization_ids);
        if (initial.length === 0 || signal.aborted) return;
        request.organization_ids = initial.map(row => row.id);
        pending = initial;
        const answer = await readProjection(transport, request, signal);
        if (
          signal.aborted ||
          answer.outcome === 'inactive' ||
          (answer.outcome === 'absent' && !copy)
        )
          return;
        const projection =
          answer.outcome === 'active' ? answer.projection : new Map<string, ProjectedMembership>();
        pending = initial.filter(row => !matchesProjection(row, projection));
        const pair = sql<string>`lower(${outbox.body}->>'app_organization_id')`;
        const queueWhere = and(
          eq(outbox.stream, 'user'),
          eq(outbox.subject, userId),
          eq(outbox.kind, 'membership'),
          inArray(pair, request.organization_ids)
        );
        if (
          pending.length === 0 &&
          !(
            await db
              .select({ id: outbox.operation_id })
              .from(outbox)
              .where(and(queueWhere, eq(outbox.dead_reason, repairableDeadReason)))
              .limit(1)
          ).length
        )
          return;

        const operationIds = await withWebAuthorityWriter(
          async tx => {
            const [locked] = await tx
              .select({ value: versions.source_version })
              .from(versions)
              .where(versionKey)
              .for('update');
            if (locked?.value !== observed?.value || signal.aborted) return [];
            // A fresh READ COMMITTED read under the version lock orders this repair or a concurrent writer's successor.
            const current = await currentDirectMemberships(tx, userId, request.organization_ids);
            pending = current.filter(row => !matchesProjection(row, projection));
            if (current.length === 0 || signal.aborted) return [];
            const queued = await tx
              .select({
                id: outbox.operation_id,
                orgId: pair,
                reason: outbox.dead_reason,
                body: outbox.body,
              })
              .from(outbox)
              .where(queueWhere);
            if (signal.aborted) return [];
            const queuedLive = new Map(
              queued.filter(row => row.reason === null).map(row => [row.orgId, row])
            );
            const repairs = pending.flatMap(row => {
              const projected = projection.get(row.id);
              if (
                projected?.status === 'removed' ||
                (projected && projected.source_version > (locked?.value ?? Date.now()))
              )
                return [];
              const repair = projected
                ? { kind: 'role' as const, source_version: projected.source_version }
                : { kind: 'missing' as const };
              const event = membershipAuthorityEvent(
                userId,
                row.id,
                row.role,
                'system:membership-reconciliation'
              );
              return [
                { ...event, body: { ...event.body, repair }, invalidates: repair.kind === 'role' },
              ];
            });
            const fresh = await enqueueReconciledMembershipAuthorities(
              tx,
              locked?.value ?? null,
              repairs.filter(row => !queuedLive.has(row.body.app_organization_id))
            );
            const superseded = new Set(fresh.map(row => row.organization_id));
            for (const row of current) {
              if (!queuedLive.has(row.id) && matchesProjection(row, projection))
                superseded.add(row.id);
            }
            if (superseded.size > 0)
              await tx.delete(outbox).where(
                and(
                  queueWhere,
                  eq(outbox.dead_reason, repairableDeadReason),
                  inArray(
                    pair,
                    [...superseded].filter(id => id !== null)
                  )
                )
              );
            const existing = repairs.flatMap(row => {
              const queued = queuedLive.get(row.body.app_organization_id);
              if (!queued || queued.body.role !== row.body.role) return [];
              const previous = MembershipRepairSchema.safeParse(queued.body.repair).data;
              const repair = row.body.repair;
              if (
                repair.kind === 'missing'
                  ? previous?.kind === 'missing'
                  : previous?.kind === 'role' && previous.source_version === repair.source_version
              )
                return [queued.id];
              return [];
            });
            return [...fresh.map(row => row.operation_id), ...existing];
          },
          { signal }
        );
        if (operationIds.length === 0 || signal.aborted) return;
        if (copy) {
          const operator = createUtsAccountOperator({
            issuer: transport.issuer,
            mint: ({ scope }) => transport.mint(scope),
          });
          await drainUtsAccounts(
            { mode: 'canary', userId },
            (snapshot, deadline) => operator.deliverAccountImport(snapshot, deadline),
            signal
          );
        }
        await pushCommittedWebAuthority(operationIds, {
          sender: createWebAuthoritySender(transport),
          signal,
        });
        if (signal.aborted) return;
        const settled = await readProjection(transport, request, signal);
        if (settled.outcome === 'active')
          pending = pending.filter(row => !matchesProjection(row, settled.projection));
      })(),
    ]);
  } catch {
    if (!signal.aborted) console.warn('[uts-web-authority] membership reconciliation unavailable');
  } finally {
    signal.removeEventListener('abort', abort);
  }
  return { pendingOrganizationIds: pending.map(row => row.id) };
}
