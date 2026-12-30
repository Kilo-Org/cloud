import type { Organization, User } from '@kilocode/db/schema';
import {
  cli_sessions_v2,
  kiloclaw_instances,
  kilocode_users,
  organization_invitations,
  organization_membership_removals,
  organization_memberships,
  organizations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import { AUTHORITY_HOLD_CHUNK_SIZE } from '@kilocode/uts-contracts';
import {
  ORGANIZATION_PARENT_ACCESS_ROLES,
  canManageOrganization,
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import type { DrizzleConnection, DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { sql } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { revokeInviteEmail } from '@kilocode/db/external-side-effect-outbox';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { loadEffectiveMembershipRows } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { lockOrganizationMembershipMutation } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  enqueueMembershipRemoved,
  membershipRemovedEvent,
  userAuthorityActor,
  withWebAuthorityWriter,
  type MembershipRemoval,
  type UserAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';

export type RemovedMemberInstance = { instanceId: string; sandboxId: string };
export type DestroyedOrganizationInstance = {
  memberId: string;
  instanceId: string;
  sandboxId: string;
};
type MembershipRemovalResult = {
  rowCount: number;
  effects: readonly UserAuthorityEvent[];
  destroyedInstances: readonly RemovedMemberInstance[];
  /** Present when live child organizations inherited from the removed parent role lost access. */
  revokedOrganizationIds?: readonly Organization['id'][];
};

export class OrganizationMembershipRemovalLimitError extends Error {
  constructor() {
    super(
      `Cannot remove more than ${AUTHORITY_HOLD_CHUNK_SIZE} organization memberships in a single removal`
    );
    this.name = 'OrganizationMembershipRemovalLimitError';
  }
}

export type InheritedMembershipRemoval = {
  organizationId: Organization['id'];
  change: MembershipRemoval['change'];
};

/**
 * The `removed` change `removeUserFromOrganization` records. A held plan names the same change
 * before the write, so both sides must derive it here.
 */
export function organizationMembershipRemoval(
  organizationId: Organization['id'],
  userId: User['id'],
  removedBy?: User['id'],
  change: MembershipRemoval['change'] = 'removed'
): MembershipRemoval {
  return {
    subject: userId,
    organizationId,
    change,
    actor: userAuthorityActor(removedBy, 'organization-membership'),
  };
}

/**
 * Live child organizations that lose inherited access when a membership carrying one of
 * `ORGANIZATION_PARENT_ACCESS_ROLES` is deleted from the parent.
 *
 * A child with no direct membership is revoked. A child where the subject keeps a direct
 * membership is preserved, except that losing a managing or billing parent role while the direct
 * role does not preserve that authority demotes the membership.
 */
export async function inheritedOrganizationMembershipRemovals(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id'],
  removedRole: OrganizationRole,
  options: { excludeOrganizationIds?: readonly Organization['id'][] } = {}
): Promise<InheritedMembershipRemoval[]> {
  if (!ORGANIZATION_PARENT_ACCESS_ROLES.some(role => role === removedRole)) return [];
  const excluded = new Set(options.excludeOrganizationIds ?? []);
  const parentWasManaging = canManageOrganization(removedRole);
  const parentWasBilling = canManageOrganizationBilling(removedRole);
  const rows = await tx
    .select({
      organizationId: organizations.id,
      directRole: organization_memberships.role,
    })
    .from(organizations)
    .leftJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .where(
      and(
        eq(organizations.parent_organization_id, organizationId),
        isNull(organizations.deleted_at)
      )
    )
    .orderBy(organizations.id);
  const removals: InheritedMembershipRemoval[] = [];
  for (const row of rows) {
    if (excluded.has(row.organizationId)) continue;
    if (row.directRole === null) {
      removals.push({ organizationId: row.organizationId, change: 'removed' });
    } else if (
      (parentWasManaging && !canManageOrganization(row.directRole)) ||
      (parentWasBilling && !canManageOrganizationBilling(row.directRole))
    ) {
      removals.push({ organizationId: row.organizationId, change: 'demoted' });
    }
  }
  return removals;
}

/**
 * Users who inherit access to the given organizations through a permitted role
 * in their parent organization. Retiring an organization must revoke these
 * users even though they hold no membership row in it.
 */
export async function inheritedParentAccessUserIds(
  connection: DrizzleConnection | DrizzleTransaction,
  organizationIds: readonly Organization['id'][]
): Promise<Map<Organization['id'], User['id'][]>> {
  const byOrganization = new Map<Organization['id'], User['id'][]>();
  if (organizationIds.length === 0) return byOrganization;
  const rows = await connection
    .select({
      organizationId: organizations.id,
      userId: organization_memberships.kilo_user_id,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      eq(organization_memberships.organization_id, organizations.parent_organization_id)
    )
    .where(
      and(
        inArray(organizations.id, [...organizationIds]),
        inArray(organization_memberships.role, [...ORGANIZATION_PARENT_ACCESS_ROLES])
      )
    );
  for (const row of rows) {
    const userIds = byOrganization.get(row.organizationId);
    if (userIds) userIds.push(row.userId);
    else byOrganization.set(row.organizationId, [row.userId]);
  }
  return byOrganization;
}

/**
 * Deletes the membership and, when a row was deleted, records the subject's `membership-removed`
 * authority event in the same transaction.
 *
 * A caller-supplied `txn` keeps the caller's boundary. With `held`, the caller applies the removal
 * inside a prepared hold for `userId`: the event is returned in `effects` for the hold to commit,
 * never enqueued. Without it, an enrolled subject's enqueue refuses and rolls the removal back.
 * A caller-owned transaction commits later and must call `invalidateOpenAiChatGptConnectorCache`
 * and `invalidateProfileRedirectPathCache` for the user after commit when `rowCount > 0`.
 *
 * `authorization` decides again on the locked target role and the actor's current roles, so a role
 * change after the caller's own check cannot slip through. Its error rolls the removal back.
 */
export async function removeUserFromOrganization(
  organizationId: Organization['id'],
  userId: User['id'],
  removedBy?: User['id'],
  txn?: DrizzleTransaction,
  held = false,
  options: {
    excludeChildOrganizationIds?: readonly Organization['id'][];
    authorization?: {
      actorId: User['id'];
      check: (
        lockedRole: OrganizationRole,
        actorRoles: { role: OrganizationRole }[]
      ) => Promise<void>;
    };
  } = {}
): Promise<MembershipRemovalResult> {
  const memberWhere = and(
    eq(organization_memberships.organization_id, organizationId),
    eq(organization_memberships.kilo_user_id, userId)
  );
  const authorizeLockedRole = async (tx: DrizzleTransaction, lockedRole: OrganizationRole) => {
    if (!options.authorization) return;
    const { actorId, check } = options.authorization;
    await check(lockedRole, await loadEffectiveMembershipRows(actorId, organizationId, tx));
  };
  const run = async (
    tx: DrizzleTransaction,
    holding: boolean
  ): Promise<MembershipRemovalResult> => {
    await lockOrganizationMembershipMutation(tx, organizationId, userId);
    // Takes the group-policy lock before the membership row lock, as every group mutation does.
    await bumpOrganizationGroupPolicyRevision(tx, organizationId, removedBy ?? userId);
    if (options.authorization) {
      const [target] = await tx
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(memberWhere)
        .for('update');
      if (target) await authorizeLockedRole(tx, target.role);
    }
    const [membership] = await tx.delete(organization_memberships).where(memberWhere).returning({
      role: organization_memberships.role,
      organizationId: organization_memberships.organization_id,
    });

    // Record the removal so webhook handlers don't re-add the user (Subscription Lifecycle 2)
    if (membership) {
      const inheritedRemovals = await inheritedOrganizationMembershipRemovals(
        tx,
        membership.organizationId,
        userId,
        membership.role,
        { excludeOrganizationIds: options.excludeChildOrganizationIds }
      );
      if (holding && inheritedRemovals.length + 1 > AUTHORITY_HOLD_CHUNK_SIZE) {
        throw new OrganizationMembershipRemovalLimitError();
      }
      const revokedChildOrganizationIds = inheritedRemovals
        .filter(removal => removal.change === 'removed')
        .map(removal => removal.organizationId);
      const revokedOrganizationIds = [organizationId, ...revokedChildOrganizationIds];

      // Soft-delete the member's org-scoped instances in the same transaction so a
      // failure cannot leave an active instance behind a committed removal whose
      // replay no longer finds a membership row. Worker teardown stays best-effort.
      const destroyedInstances = await tx
        .update(kiloclaw_instances)
        .set({ destroyed_at: new Date().toISOString() })
        .where(
          and(
            eq(kiloclaw_instances.user_id, userId),
            inArray(kiloclaw_instances.organization_id, revokedOrganizationIds),
            isNull(kiloclaw_instances.destroyed_at)
          )
        )
        .returning({
          instanceId: kiloclaw_instances.id,
          sandboxId: kiloclaw_instances.sandbox_id,
        });
      await tx
        .update(cli_sessions_v2)
        .set({ public_id: null })
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, userId),
            inArray(cli_sessions_v2.organization_id, revokedOrganizationIds)
          )
        );

      // Public links are also recorded in the share table, so removal revokes them in the same
      // transaction. A later rejoin must not restore a link the removed member had published.
      await tx
        .update(shared_cloud_agent_sessions)
        .set({ revoked_at: sql`now()` })
        .where(
          and(
            eq(shared_cloud_agent_sessions.kilo_user_id, userId),
            inArray(shared_cloud_agent_sessions.organization_id, revokedOrganizationIds),
            isNull(shared_cloud_agent_sessions.revoked_at)
          )
        );

      await tx
        .insert(organization_membership_removals)
        .values({
          organization_id: organizationId,
          kilo_user_id: userId,
          removed_by: removedBy,
          previous_role: membership.role,
        })
        .onConflictDoUpdate({
          target: [
            organization_membership_removals.organization_id,
            organization_membership_removals.kilo_user_id,
          ],
          set: {
            removed_at: sql`now()`,
            removed_by: removedBy,
            previous_role: membership.role,
          },
        });

      // Pending invitations are deleted with the membership they belong to,
      // so the invitation list and the membership stay consistent. Both
      // sides are compared in normalized form, matching how acceptance
      // resolves the invitation email.
      const [member] = await tx
        .select({
          email: sql<string>`coalesce(${kilocode_users.normalized_email}, lower(${kilocode_users.google_user_email}))`,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId))
        .limit(1);

      if (member) {
        const pending = await tx
          .select({ id: organization_invitations.id, email: organization_invitations.email })
          .from(organization_invitations)
          .where(
            and(
              eq(organization_invitations.organization_id, organizationId),
              isNull(organization_invitations.accepted_at),
              gt(organization_invitations.expires_at, sql`NOW()`)
            )
          );

        const normalizedMember = normalizeEmail(member.email);
        const removable = pending.filter(
          invitation => normalizeEmail(invitation.email) === normalizedMember
        );

        for (const invitation of removable) {
          await tx
            .delete(organization_invitations)
            .where(eq(organization_invitations.id, invitation.id));

          // An invitation row that is gone must never produce a later invite
          // email. Mark the outbox rows terminal and drop their PII and invite
          // URL so the cron drain skips them.
          await revokeInviteEmail(tx, invitation.id);
        }
      }

      const removals = [
        organizationMembershipRemoval(membership.organizationId, userId, removedBy),
        ...inheritedRemovals.map(inherited =>
          organizationMembershipRemoval(
            inherited.organizationId,
            userId,
            removedBy,
            inherited.change
          )
        ),
      ];
      const revokedOrganizationIdsResult =
        revokedChildOrganizationIds.length > 0 ? revokedOrganizationIds : undefined;
      if (holding) {
        const effects: UserAuthorityEvent[] = [];
        for (const removal of removals) {
          effects.push(await membershipRemovedEvent(tx, removal));
        }
        return {
          rowCount: 1,
          effects,
          destroyedInstances,
          ...(revokedOrganizationIdsResult
            ? { revokedOrganizationIds: revokedOrganizationIdsResult }
            : {}),
        };
      }
      for (const removal of removals) {
        await enqueueMembershipRemoved(tx, removal);
      }
      return {
        rowCount: 1,
        effects: [],
        destroyedInstances,
        ...(revokedOrganizationIdsResult
          ? { revokedOrganizationIds: revokedOrganizationIdsResult }
          : {}),
      };
    }

    return { rowCount: 0, effects: [], destroyedInstances: [] };
  };

  if (txn) return run(txn, held);

  const result = (await requiresWebAuthorityHold(userId))
    ? ((await runHeldWebAuthorityMutation({
        subject: userId,
        async plan(tx) {
          await lockOrganizationMembershipMutation(tx, organizationId, userId);
          await lockOrganizationGroupPolicy(tx, organizationId);
          const [membership] = await tx
            .select({
              role: organization_memberships.role,
              organizationId: organization_memberships.organization_id,
            })
            .from(organization_memberships)
            .where(memberWhere)
            .for('update');
          if (!membership) return null;
          await authorizeLockedRole(tx, membership.role);
          const inheritedRemovals = await inheritedOrganizationMembershipRemovals(
            tx,
            membership.organizationId,
            userId,
            membership.role,
            { excludeOrganizationIds: options.excludeChildOrganizationIds }
          );
          const removals = [
            organizationMembershipRemoval(membership.organizationId, userId, removedBy),
            ...inheritedRemovals.map(inherited =>
              organizationMembershipRemoval(
                inherited.organizationId,
                userId,
                removedBy,
                inherited.change
              )
            ),
          ];
          if (removals.length > AUTHORITY_HOLD_CHUNK_SIZE) {
            throw new OrganizationMembershipRemovalLimitError();
          }
          const effects: UserAuthorityEvent[] = [];
          for (const removal of removals) {
            effects.push(await membershipRemovedEvent(tx, removal));
          }
          return {
            mutation: ['membership-removed', membership.organizationId, membership.role],
            effects,
          };
        },
        async apply(tx) {
          const value = await run(tx, true);
          return { value, effects: value.effects };
        },
      })) ?? { rowCount: 0, effects: [], destroyedInstances: [] })
    : await withWebAuthorityWriter(tx => run(tx, false));

  // Connector-cache invalidation and session access invalidation are best-effort
  // post-commit work and must not run inside a caller-provided transaction; the
  // caller handles them after commit. Instance rows were soft-deleted in the
  // transaction above.
  if (result.rowCount > 0) {
    invalidateOpenAiChatGptConnectorCache(userId);
    invalidateProfileRedirectPathCache(userId);
    await invalidateMemberSessionAccess(organizationId, userId);
    for (const revokedOrganizationId of result.revokedOrganizationIds ?? []) {
      if (revokedOrganizationId !== organizationId) {
        await closeMemberCloudAgentOrgStreams(revokedOrganizationId, userId);
      }
    }
    await cleanupRemovedMemberInstances(userId, organizationId, result.destroyedInstances);
  }

  return result;
}

/**
 * Soft-deletes active KiloClaw instances owned by the given organizations in
 * the caller's transaction, so a committed organization deletion cannot leave
 * active instances behind it.
 */
export async function softDeleteOrganizationKiloClawInstances(
  tx: DrizzleTransaction,
  organizationIds: readonly Organization['id'][]
): Promise<DestroyedOrganizationInstance[]> {
  if (organizationIds.length === 0) return [];
  return tx
    .update(kiloclaw_instances)
    .set({ destroyed_at: new Date().toISOString() })
    .where(
      and(
        inArray(kiloclaw_instances.organization_id, [...organizationIds]),
        isNull(kiloclaw_instances.destroyed_at)
      )
    )
    .returning({
      memberId: kiloclaw_instances.user_id,
      instanceId: kiloclaw_instances.id,
      sandboxId: kiloclaw_instances.sandbox_id,
    });
}

export const ORGANIZATION_INSTANCE_DESTROY_CONCURRENCY = 8;
export const ORGANIZATION_INSTANCE_DESTROY_BUDGET_MS = 20_000;

type OrganizationInstanceDestroyTarget = { memberId: string; instanceId: string };

/**
 * Destroys instances in bounded waves under one shared deadline, passing each
 * request a signal bounded by the remaining budget.
 */
async function destroyOrganizationInstances(
  client: KiloClawInternalClient,
  targets: readonly OrganizationInstanceDestroyTarget[]
): Promise<{ instanceId: string; error: unknown }[]> {
  const deadline = Date.now() + ORGANIZATION_INSTANCE_DESTROY_BUDGET_MS;
  const failures: { instanceId: string; error: unknown }[] = [];
  let skipped = 0;
  for (let index = 0; index < targets.length; index += ORGANIZATION_INSTANCE_DESTROY_CONCURRENCY) {
    if (Date.now() >= deadline) {
      skipped = targets.length - index;
      break;
    }
    const wave = targets.slice(index, index + ORGANIZATION_INSTANCE_DESTROY_CONCURRENCY);
    const results = await Promise.allSettled(
      wave.map(({ memberId, instanceId }) =>
        client.destroy(memberId, instanceId, {
          reason: 'org_member_cleanup',
          signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
        })
      )
    );
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        failures.push({ instanceId: wave[i].instanceId, error: result.reason });
      }
    }
  }
  if (skipped > 0) {
    console.warn(
      `[kiloclaw-org] Skipped destroying ${skipped} instance(s) after the cleanup budget elapsed`
    );
  }
  return failures;
}

/**
 * Best-effort worker teardown for organization instances already soft-deleted
 * in the organization deletion transaction.
 */
export async function cleanupDestroyedOrganizationInstances(
  organizationIds: readonly Organization['id'][],
  destroyedInstances: readonly DestroyedOrganizationInstance[]
): Promise<void> {
  if (destroyedInstances.length === 0) return;

  const organizationLabel = organizationIds.join(', ');
  try {
    const client = new KiloClawInternalClient();
    const failures = await destroyOrganizationInstances(client, destroyedInstances);
    for (const { instanceId, error } of failures) {
      console.error(
        `[kiloclaw-org] Failed to destroy worker instance ${instanceId} for organization ${organizationLabel}:`,
        error
      );
    }
    console.log(
      `[kiloclaw-org] Destroyed ${destroyedInstances.length} instance(s) for organization(s) ${organizationLabel}`
    );
  } catch (err) {
    console.error(
      `[kiloclaw-org] Failed to clean up KiloClaw instances for organization(s) ${organizationLabel}:`,
      err
    );
  }
}

/**
 * Best-effort worker teardown for instances already soft-deleted in the
 * membership removal transaction.
 */
export async function cleanupRemovedMemberInstances(
  memberId: string,
  organizationId: string,
  destroyedInstances: readonly RemovedMemberInstance[]
): Promise<void> {
  if (destroyedInstances.length === 0) return;

  // Worker calls are best-effort: the Postgres rows are already soft-deleted,
  // so even if a worker call fails the instance is "dead" from the platform
  // perspective and reconciliation will clean up.
  try {
    const client = new KiloClawInternalClient();
    const failures = await destroyOrganizationInstances(
      client,
      destroyedInstances.map(({ instanceId }) => ({ memberId, instanceId }))
    );
    for (const { instanceId, error } of failures) {
      console.error(
        `[kiloclaw-org] Failed to destroy worker instance ${instanceId} for removed member ${memberId}:`,
        error
      );
    }
    console.log(
      `[kiloclaw-org] Destroyed ${destroyedInstances.length} instance(s) for removed member ${memberId} in org ${organizationId}`
    );
  } catch (err) {
    console.error(
      `[kiloclaw-org] Failed to clean up KiloClaw instances for removed member ${memberId}:`,
      err
    );
  }
}

/**
 * Best-effort: a removed member loses cached Session Ingest access within the
 * cache TTL even when this call fails, so removal never fails on it.
 */
export async function invalidateMemberSessionAccess(
  organizationId: Organization['id'],
  userId: User['id']
): Promise<void> {
  try {
    // The parent membership can also authorize sessions cached under child organizations.
    await invalidateOrganizationSessionAccess(userId, organizationId, { allSessions: true });
  } catch (error) {
    errorExceptInTest('Failed to invalidate cached session access for organization member', {
      organizationId,
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Best-effort: close the member's live Cloud Agent stream sockets.
  await closeMemberCloudAgentOrgStreams(organizationId, userId);
}

/** Best-effort stream closure for one organization; a failure never blocks other organizations. */
export async function closeMemberCloudAgentOrgStreams(
  organizationId: Organization['id'],
  userId: User['id']
): Promise<void> {
  try {
    await closeCloudAgentOrgStreams(userId, organizationId);
  } catch (error) {
    errorExceptInTest('Failed to close Cloud Agent streams for organization member', {
      organizationId,
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Invalidate cached session access and close live streams for affected users.
 * Failures stay best-effort; the database-backed access predicate denies
 * immediately and cached grants expire within their 60-second TTL.
 *
 * The fan-out is bounded so an organization deletion cannot hold a serverless
 * invocation open for a membership count's worth of upstream calls. Users not
 * reached before the budget elapses keep the existing cache bound.
 */
export const MEMBER_SESSION_INVALIDATION_BUDGET_MS = 20_000;

export async function invalidateOrganizationSessionAccessForUsers(
  organizationId: Organization['id'],
  userIds: readonly User['id'][],
  options: { budgetMs?: number } = {}
): Promise<void> {
  const budgetMs = options.budgetMs ?? MEMBER_SESSION_INVALIDATION_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const batchSize = 10;
  for (let index = 0; index < userIds.length; index += batchSize) {
    if (Date.now() >= deadline) {
      break;
    }
    await Promise.all(
      userIds
        .slice(index, index + batchSize)
        .map(userId => invalidateMemberSessionAccess(organizationId, userId))
    );
  }
}
