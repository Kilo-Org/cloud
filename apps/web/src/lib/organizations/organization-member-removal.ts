import type { Organization, User } from '@kilocode/db/schema';
import {
  cli_sessions_v2,
  external_side_effect_outbox,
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
  ORGANIZATION_MANAGE_ROLES,
  ORGANIZATION_PARENT_ACCESS_ROLES,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { sql } from '@kilocode/web-shared/lib/drizzle';
import { and, eq, gt, inArray, isNull, notInArray } from 'drizzle-orm';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import { closeCloudAgentOrgStreams } from '@/lib/cloud-agent-next/cloud-agent-internal-api';
import { KiloClawInternalClient } from '@/lib/kiloclaw/kiloclaw-internal-client';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicies,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { lockOrganizationMembershipMutations } from '@kilocode/web-shared/lib/organizations/organizations';
import { lockOrganizationHierarchyMutations } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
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

type DirectChildMembership = {
  organizationId: Organization['id'];
  role: OrganizationRole;
};

export class OrganizationMembershipRemovalConflictError extends Error {
  constructor() {
    super('Organization hierarchy changed during membership removal; retry the operation');
    this.name = 'OrganizationMembershipRemovalConflictError';
  }
}

/**
 * Live direct child organizations, independent of the subject's memberships.
 * Soft-deleted children and explicitly excluded organizations are not
 * candidates.
 */
export async function liveDirectChildOrganizationIds(
  tx: DrizzleTransaction,
  organizationIds: readonly Organization['id'][],
  excludeOrganizationIds: readonly Organization['id'][] = []
): Promise<Organization['id'][]> {
  const parents = [...new Set(organizationIds)];
  if (parents.length === 0) return [];
  const excluded = [...new Set(excludeOrganizationIds)];
  const conditions = [
    inArray(organizations.parent_organization_id, parents),
    isNull(organizations.deleted_at),
  ];
  if (excluded.length > 0) {
    conditions.push(notInArray(organizations.id, excluded));
  }
  const rows = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(...conditions))
    .orderBy(organizations.id);
  return rows.map(row => row.id);
}

/**
 * Live direct child organizations where the subject still holds a direct
 * membership. Soft-deleted children and explicitly excluded organizations are
 * not candidates.
 */
async function liveDirectChildMemberships(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id'],
  excludeOrganizationIds: readonly Organization['id'][] = []
): Promise<DirectChildMembership[]> {
  const excluded = [...new Set(excludeOrganizationIds)];
  const conditions = [
    eq(organizations.parent_organization_id, organizationId),
    isNull(organizations.deleted_at),
    eq(organization_memberships.kilo_user_id, userId),
  ];
  if (excluded.length > 0) {
    conditions.push(notInArray(organizations.id, excluded));
  }
  return tx
    .select({
      organizationId: organizations.id,
      role: organization_memberships.role,
    })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .where(and(...conditions))
    .orderBy(organizations.id);
}

/**
 * Locks the parent and every eligible live direct child organization in
 * ascending id order before any write. Child organizations are locked
 * independently of the subject's current memberships so a membership inserted
 * concurrently is still covered by its advisory lock. The hierarchy lock keeps
 * the child set from expanding while those locks are acquired; a direct
 * database change that still expands it aborts before writing rather than
 * taking locks out of order.
 */
async function lockMembershipRemovalOrganizations(
  tx: DrizzleTransaction,
  organizationId: Organization['id'],
  userId: User['id'],
  cascadeDirectChildMemberships: boolean,
  excludeChildOrganizationIds: readonly Organization['id'][],
  lockedOrganizationIds?: ReadonlySet<Organization['id']>
): Promise<ReadonlySet<Organization['id']>> {
  let childOrganizationIds: Organization['id'][] = [];
  if (lockedOrganizationIds) {
    if (!lockedOrganizationIds.has(organizationId)) {
      throw new OrganizationMembershipRemovalConflictError();
    }
    if (cascadeDirectChildMemberships) {
      childOrganizationIds = await liveDirectChildOrganizationIds(
        tx,
        [organizationId],
        excludeChildOrganizationIds
      );
      if (childOrganizationIds.some(id => !lockedOrganizationIds.has(id))) {
        throw new OrganizationMembershipRemovalConflictError();
      }
    }
    return new Set([organizationId, ...childOrganizationIds]);
  }
  if (cascadeDirectChildMemberships) {
    await lockOrganizationHierarchyMutations(tx, [organizationId]);
    childOrganizationIds = await liveDirectChildOrganizationIds(
      tx,
      [organizationId],
      excludeChildOrganizationIds
    );
  }
  const organizationIds = [...new Set([organizationId, ...childOrganizationIds])].sort();
  await lockOrganizationMembershipMutations(tx, organizationIds, userId);
  await lockOrganizationGroupPolicies(tx, organizationIds);
  if (cascadeDirectChildMemberships) {
    const currentChildOrganizationIds = await liveDirectChildOrganizationIds(
      tx,
      [organizationId],
      excludeChildOrganizationIds
    );
    if (currentChildOrganizationIds.some(id => !organizationIds.includes(id))) {
      throw new OrganizationMembershipRemovalConflictError();
    }
  }
  return new Set(organizationIds);
}

/**
 * One removal per affected organization in deterministic organization id
 * order. A removed child supersedes a demotion for the same organization, so no
 * organization gets two events.
 */
function membershipRemovalEntries(
  organizationId: Organization['id'],
  userId: User['id'],
  removedBy: User['id'] | undefined,
  cascadedChildOrganizationIds: readonly Organization['id'][],
  inheritedRemovals: readonly InheritedMembershipRemoval[]
): MembershipRemoval[] {
  const changes = new Map<Organization['id'], MembershipRemoval['change']>();
  changes.set(organizationId, 'removed');
  for (const childOrganizationId of cascadedChildOrganizationIds) {
    changes.set(childOrganizationId, 'removed');
  }
  for (const inherited of inheritedRemovals) {
    const existing = changes.get(inherited.organizationId);
    if (existing === 'removed') continue;
    if (existing === undefined || inherited.change === 'removed') {
      changes.set(inherited.organizationId, inherited.change);
    }
  }
  return [...changes.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map(id => organizationMembershipRemoval(id, userId, removedBy, changes.get(id) ?? 'removed'));
}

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
 * membership is preserved, except that losing a managing parent role while only a non-managing
 * direct role remains demotes the membership.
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
  const parentWasManaging = ORGANIZATION_MANAGE_ROLES.some(role => role === removedRole);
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
      parentWasManaging &&
      !ORGANIZATION_MANAGE_ROLES.some(role => role === row.directRole)
    ) {
      removals.push({ organizationId: row.organizationId, change: 'demoted' });
    }
  }
  return removals;
}

export type RemoveUserFromOrganizationOptions = {
  excludeChildOrganizationIds?: readonly Organization['id'][];
  /** SCIM directory sync opts out to preserve customer-created sub-organizations. */
  cascadeDirectChildMemberships?: boolean;
  /**
   * Locks the caller's transaction already holds for every candidate
   * organization, acquired in the shared order: hierarchy before ascending
   * membership before ascending group-policy. Transaction-managing callers
   * pass this so a nested removal validates the locked scope instead of
   * reacquiring locks out of order.
   */
  lockedOrganizationIds?: ReadonlySet<Organization['id']>;
};

/**
 * Deletes the membership and, when a row was deleted, records the subject's `membership-removed`
 * authority event in the same transaction.
 *
 * A caller-supplied `txn` keeps the caller's boundary. With `held`, the caller applies the removal
 * inside a prepared hold for `userId`: the event is returned in `effects` for the hold to commit,
 * never enqueued. Without it, an enrolled subject's enqueue refuses and rolls the removal back.
 */
export async function removeUserFromOrganization(
  organizationId: Organization['id'],
  userId: User['id'],
  removedBy?: User['id'],
  txn?: DrizzleTransaction,
  held = false,
  options: RemoveUserFromOrganizationOptions = {}
): Promise<MembershipRemovalResult> {
  const memberWhere = and(
    eq(organization_memberships.organization_id, organizationId),
    eq(organization_memberships.kilo_user_id, userId)
  );
  const cascadeDirectChildMemberships = options.cascadeDirectChildMemberships ?? true;
  const excludedChildOrganizationIds = options.excludeChildOrganizationIds ?? [];
  const run = async (
    tx: DrizzleTransaction,
    holding: boolean
  ): Promise<MembershipRemovalResult> => {
    const lockedOrganizationIds = await lockMembershipRemovalOrganizations(
      tx,
      organizationId,
      userId,
      cascadeDirectChildMemberships,
      excludedChildOrganizationIds,
      options.lockedOrganizationIds
    );

    const [membership] = await tx.delete(organization_memberships).where(memberWhere).returning({
      role: organization_memberships.role,
      organizationId: organization_memberships.organization_id,
    });

    // Record the removal so webhook handlers don't re-add the user (Subscription Lifecycle 2)
    if (membership) {
      await bumpOrganizationGroupPolicyRevision(tx, organizationId, removedBy ?? userId);

      // Re-read under the locks so direct children match the state this
      // transaction removes from. Cascading applies regardless of the parent
      // role, and tombstones/deletes only rows that were actually present.
      const directChildren = cascadeDirectChildMemberships
        ? await liveDirectChildMemberships(
            tx,
            membership.organizationId,
            userId,
            excludedChildOrganizationIds
          )
        : [];
      if (directChildren.some(child => !lockedOrganizationIds.has(child.organizationId))) {
        throw new OrganizationMembershipRemovalConflictError();
      }
      let cascadedChildren: DirectChildMembership[] = [];
      if (directChildren.length > 0) {
        cascadedChildren = await tx
          .delete(organization_memberships)
          .where(
            and(
              eq(organization_memberships.kilo_user_id, userId),
              inArray(
                organization_memberships.organization_id,
                directChildren.map(child => child.organizationId)
              )
            )
          )
          .returning({
            organizationId: organization_memberships.organization_id,
            role: organization_memberships.role,
          });
      }
      const cascadedChildOrganizationIds = cascadedChildren
        .map(child => child.organizationId)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const childOrganizationId of cascadedChildOrganizationIds) {
        await bumpOrganizationGroupPolicyRevision(tx, childOrganizationId, removedBy ?? userId);
      }

      const inheritedRemovals = await inheritedOrganizationMembershipRemovals(
        tx,
        membership.organizationId,
        userId,
        membership.role,
        {
          excludeOrganizationIds: [
            ...excludedChildOrganizationIds,
            ...cascadedChildOrganizationIds,
          ],
        }
      );
      const removals = membershipRemovalEntries(
        membership.organizationId,
        userId,
        removedBy,
        cascadedChildOrganizationIds,
        inheritedRemovals
      );
      if (holding && removals.length > AUTHORITY_HOLD_CHUNK_SIZE) {
        throw new OrganizationMembershipRemovalLimitError();
      }
      const revokedChildOrganizationIds = [
        ...new Set([
          ...cascadedChildOrganizationIds,
          ...inheritedRemovals
            .filter(removal => removal.change === 'removed')
            .map(removal => removal.organizationId),
        ]),
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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

      const tombstones = [
        { organizationId, previousRole: membership.role },
        ...cascadedChildren.map(child => ({
          organizationId: child.organizationId,
          previousRole: child.role,
        })),
      ];
      for (const tombstone of tombstones) {
        await tx
          .insert(organization_membership_removals)
          .values({
            organization_id: tombstone.organizationId,
            kilo_user_id: userId,
            removed_by: removedBy,
            previous_role: tombstone.previousRole,
          })
          .onConflictDoUpdate({
            target: [
              organization_membership_removals.organization_id,
              organization_membership_removals.kilo_user_id,
            ],
            set: {
              removed_at: sql`now()`,
              removed_by: removedBy,
              previous_role: tombstone.previousRole,
            },
          });
      }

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
        const invitationOrganizationIds = [organizationId, ...cascadedChildOrganizationIds];
        const pending = await tx
          .select({ id: organization_invitations.id, email: organization_invitations.email })
          .from(organization_invitations)
          .where(
            and(
              inArray(organization_invitations.organization_id, invitationOrganizationIds),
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
          // email. Mark the outbox rows terminal so the cron drain skips them
          // (same shape as the deleteInvite procedure).
          await tx
            .update(external_side_effect_outbox)
            .set({
              status: 'failed',
              claimed_at: null,
              next_attempt_at: null,
              last_error: 'revoked',
            })
            .where(eq(external_side_effect_outbox.invitation_id, invitation.id));
        }
      }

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
          const lockedOrganizationIds = await lockMembershipRemovalOrganizations(
            tx,
            organizationId,
            userId,
            cascadeDirectChildMemberships,
            excludedChildOrganizationIds,
            options.lockedOrganizationIds
          );
          const [membership] = await tx
            .select({
              role: organization_memberships.role,
              organizationId: organization_memberships.organization_id,
            })
            .from(organization_memberships)
            .where(memberWhere)
            .for('update');
          if (!membership) return null;
          const cascadedChildren = cascadeDirectChildMemberships
            ? await liveDirectChildMemberships(
                tx,
                membership.organizationId,
                userId,
                excludedChildOrganizationIds
              )
            : [];
          if (cascadedChildren.some(child => !lockedOrganizationIds.has(child.organizationId))) {
            throw new OrganizationMembershipRemovalConflictError();
          }
          const cascadedChildOrganizationIds = cascadedChildren
            .map(child => child.organizationId)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          const inheritedRemovals = await inheritedOrganizationMembershipRemovals(
            tx,
            membership.organizationId,
            userId,
            membership.role,
            {
              excludeOrganizationIds: [
                ...excludedChildOrganizationIds,
                ...cascadedChildOrganizationIds,
              ],
            }
          );
          const removals = membershipRemovalEntries(
            membership.organizationId,
            userId,
            removedBy,
            cascadedChildOrganizationIds,
            inheritedRemovals
          );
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

  // Session access invalidation and KiloClaw worker teardown are best-effort
  // network calls and must not run inside a caller-provided transaction; the
  // caller handles them after commit. Instance rows were soft-deleted in the
  // transaction above.
  if (result.rowCount > 0) {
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
    const results = await Promise.allSettled(
      destroyedInstances.map(({ instanceId }) =>
        client.destroy(memberId, instanceId, { reason: 'org_member_cleanup' })
      )
    );
    for (const [i, result] of results.entries()) {
      if (result.status === 'rejected') {
        console.error(
          `[kiloclaw-org] Failed to destroy worker instance ${destroyedInstances[i].instanceId} for removed member ${memberId}:`,
          result.reason
        );
      }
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
