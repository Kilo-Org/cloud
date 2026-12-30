import { AUTHORITY_HOLD_CHUNK_SIZE, KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';

import {
  cleanupRemovedMemberInstances,
  invalidateMemberSessionAccess,
  organizationMembershipRemoval,
  OrganizationMembershipRemovalLimitError,
  removeUserFromOrganization,
  type RemovedMemberInstance,
} from '@/lib/organizations/organization-member-removal';
import {
  membershipRemovedEvent,
  withWebAuthorityWriter,
  type UserAuthorityEvent,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { runAfterResponse } from '@/lib/after-response';
import { invalidateOpenAiChatGptConnectorCache } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/connector-cache';
import { invalidateProfileRedirectPathCache } from '@kilocode/web-shared/lib/organizations/profile-redirect-path-cache';
import { cleanupRemovedClaudeProfilesForUser } from '@/lib/claude-billing/delete';
import { InviteEmailSchema } from '@/lib/organizations/invite-email';
import {
  OrganizationRoleUpdateLimitError,
  updateUserRoleInOrganization,
  addUserToOrganization,
  clearOrganizationMembershipRemovals,
  lockOrganizationMembershipMutation,
  getOrganizationById,
  getPublicOrganizationMembers,
  assertInviteeAddressIsAvailable,
  inviteUserToOrganization,
  getAcceptInviteUrl,
  hashOrganizationInviteToken,
  lockOrganizationMembershipMutations,
  CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER,
  ORGANIZATION_MISSING_MESSAGE,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  bumpOrganizationGroupPolicyRevision,
  lockOrganizationGroupPolicies,
} from '@kilocode/web-shared/lib/organizations/organization-groups';
import { OrganizationSsoDomainMismatchError } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { updateOrganizationUserLimit } from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  organization_memberships,
  organization_invitations,
  kilocode_users,
  organizations,
} from '@kilocode/db/schema';
import { db, readDb, sql, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  findOrganizationMembers,
  OrganizationMemberSearchQuerySchema,
} from '@/lib/organizations/organization-member-search';
import {
  assertOrganizationSso,
  assertSignedOrganizationTarget,
  OrganizationIdInputSchema,
  organizationAdminMutationProcedure,
  organizationBillingMutationProcedure,
  organizationMemberProcedure,
  organizationAccessRole,
  resolveOrganizationAccess,
  type OrganizationAccessContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';

import {
  inviteConsumesSeat,
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
  ORGANIZATION_MANAGE_ROLES,
} from '@kilocode/app-shared/organizations';
import {
  assertInviteSeatCapacity,
  lockOrganizationInvites,
} from '@/lib/organizations/organization-seats';
import { getLowerDomainFromEmail, normalizeEmail } from '@kilocode/web-shared/lib/email-address';
import {
  addAdminAuditMetadata,
  adminAuditErrorCode,
  organizationActionTarget,
  recordAdminAction,
  runElevatedOrganizationWrite,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  enqueueInviteEmail,
  resetInviteEmailForResend,
  revokeInviteEmail,
} from '@kilocode/db/external-side-effect-outbox';
import { TRPCError } from '@trpc/server';
import { and, eq, gt, inArray, isNull } from 'drizzle-orm';
import pLimit from 'p-limit';
import { randomUUID } from 'node:crypto';
import * as z from 'zod';
import {
  createAuditLog,
  createAuditLogs,
} from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { successResult } from '@kilocode/web-shared/lib/maybe-result';
import { invalidateOrganizationSessionAccess } from '@/lib/session-ingest-client';
import {
  OrganizationRoleSchema,
  PublicOrganizationMembersSchema,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import { enforceProcedureRateLimits } from '../procedure-rate-limit';
import { MAX_DAILY_LIMIT_USD } from '@kilocode/web-shared/lib/organizations/constants';

const UpdateMemberSchema = OrganizationIdInputSchema.extend({
  memberId: z.string(),
  role: OrganizationRoleSchema.optional(),
  dailyUsageLimitUsd: z.number().min(0).max(MAX_DAILY_LIMIT_USD).nullable().optional(),
});

const RemoveMemberSchema = OrganizationIdInputSchema.extend({
  memberId: z.string(),
});

const InviteMemberSchema = OrganizationIdInputSchema.extend({
  email: InviteEmailSchema,
  role: OrganizationRoleSchema,
});

const DeleteInviteSchema = OrganizationIdInputSchema.extend({
  inviteId: z.string(),
});

const ResendInviteSchema = OrganizationIdInputSchema.extend({
  inviteId: z.string(),
});

const SetChildMembershipsSchema = OrganizationIdInputSchema.extend({
  memberId: z.string(),
  childOrganizationIds: z.array(z.uuid()),
});

const OWNER_AUTHORITY_MESSAGE = 'Only an organization owner can manage owners';

type OwnerAuthority = { elevated: boolean; staffAdmitted: boolean };

const OWNER_AUTHORITY_AUDIT_ACTION = 'organization.owner_authority.elevate' as const;
const POST_COMMIT_INVALIDATION_CONCURRENCY = 10;

/**
 * Records one resolver-level staff admission observed after the middleware
 * admitted the caller as a real organization member. Owner-target writes record
 * `organization.owner_authority.elevate`; non-owner writes that elevated via
 * late staff admission record `organization.elevated_write`. The write goes
 * through `recordAdminAction`, which marks the enclosing organization audit
 * scope, so a staff admission the middleware already audited is never written
 * twice. Real owners and org admins acting within their role write nothing.
 */
async function withOwnerAuthorityAudit<T>(
  ctx: OrganizationAccessContext,
  organizationId: string,
  procedure: string,
  authority: OwnerAuthority,
  metadata: Record<string, unknown>,
  run: () => Promise<T>
): Promise<T> {
  if (!authority.staffAdmitted) return run();
  const entry = authority.elevated
    ? ({
        action: OWNER_AUTHORITY_AUDIT_ACTION,
        target: organizationActionTarget(organizationId),
        message: `Used platform-admin owner authority for ${procedure}`,
        metadata: { procedure, ...metadata },
      } as const)
    : ({
        action: 'organization.elevated_write',
        target: organizationActionTarget(organizationId),
        message: `Elevated organization write: ${procedure}`,
        metadata: { procedure, ...metadata },
      } as const);
  try {
    const result = await run();
    await recordAdminAction(ctx, entry);
    return result;
  } catch (error) {
    await recordAdminAction(ctx, {
      ...entry,
      outcome: 'failure',
      errorCode: adminAuditErrorCode(error),
    });
    throw error;
  }
}

/**
 * Reserves owner authority for owners. Admins match owners everywhere else, but
 * may not grant the owner role nor act on an existing owner's membership. Both
 * halves are required: allowing only one would let an admin strip every owner
 * while being unable to appoint a replacement, leaving the org with no owner.
 *
 * Kilo staff whose own membership is below owner are refused like any admin:
 * a support grant never stands in over a membership.
 *
 * The returned flag says the owner authority came from a staff or support
 * admission, so a caller that acts on it can record the elevation.
 */
async function requireOwnerAuthority(
  ctx: OrganizationAccessContext,
  organizationId: string,
  target: { currentRole?: OrganizationRole | null; nextRole?: OrganizationRole | null },
  actorRoles?: { role: OrganizationRole }[]
): Promise<OwnerAuthority> {
  const targetOwner = target.currentRole === 'owner' || target.nextRole === 'owner';

  // One admission decides both halves: a locked transaction passes its
  // `actorRoles` snapshot so the membership table is never read again, while
  // a lost manage role still passes the full staff guard.
  const access = await resolveOrganizationAccess(ctx, organizationId, {
    roles: ORGANIZATION_MANAGE_ROLES,
    ...(actorRoles !== undefined ? { membershipRows: actorRoles } : {}),
  });
  if (access.kind === 'member') {
    if (access.role === 'owner') return { elevated: false, staffAdmitted: false };
    if (!targetOwner) return { elevated: false, staffAdmitted: false };
    throw new TRPCError({ code: 'FORBIDDEN', message: OWNER_AUTHORITY_MESSAGE });
  }

  if (!ORGANIZATION_MANAGE_ROLES.some(role => role === organizationAccessRole(ctx, access))) {
    throw ownerRoleDenied();
  }
  // A support grant stands in as an admin, never an owner: like a member admin, it cannot act
  // on an owner or an owner invitation.
  if (targetOwner && access.kind === 'support') throw ownerRoleDenied();
  return { elevated: targetOwner, staffAdmitted: true };
}

function ownerRoleDenied(): TRPCError {
  return new TRPCError({
    code: 'UNAUTHORIZED',
    message: 'You do not have the required organizational role to access this feature',
  });
}

/** Invitations and resends share these limits, so revoking and inviting again resets nothing. */
async function enforceInviteEmailLimits(
  actorId: string,
  organizationId: string,
  email: string
): Promise<void> {
  await enforceProcedureRateLimits([
    {
      operation: 'organization-invite-actor',
      subject: actorId,
      limit: 200,
      windowSeconds: 3600,
    },
    {
      operation: 'organization-invite-recipient',
      subject: `${organizationId}:${normalizeEmail(email)}`,
      limit: 10,
      windowSeconds: 3600,
    },
  ]);
}

async function getDirectOrganizationRole(
  organizationId: string,
  userId: string
): Promise<OrganizationRole | null> {
  const [membership] = await db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, userId)
      )
    )
    .limit(1);

  return membership?.role ?? null;
}

/**
 * The shared owner-or-billing-manager write guard: the role, then an active
 * subscription or trial.
 */
async function requireBillingWriteAccess(
  ctx: OrganizationAccessContext,
  organizationId: string
): Promise<void> {
  await resolveOrganizationAccess(ctx, organizationId, { roles: ORGANIZATION_BILLING_ROLES });
  await requireActiveSubscriptionOrTrial(organizationId);
}

type ChildMembershipTargets = { parentMemberEmail: string; childIds: string[] };

/**
 * What a child-membership update acts on: the target's parent membership and
 * the parent's live direct children, sorted. Refuses a target that is not a
 * human member of the parent, and a selection naming any other organization.
 */
async function readChildMembershipTargets(
  organizationId: string,
  memberId: string,
  childOrganizationIds: readonly string[]
): Promise<ChildMembershipTargets> {
  const [parentMember] = await db
    .select({
      email: kilocode_users.google_user_email,
      isBot: kilocode_users.is_bot,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, memberId)
      )
    )
    .limit(1);

  if (!parentMember || parentMember.isBot) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'User is not a member of the parent organization',
    });
  }

  const childOrganizations = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(
      and(
        eq(organizations.parent_organization_id, organizationId),
        isNull(organizations.deleted_at)
      )
    );
  const childIds = new Set(childOrganizations.map(child => child.id));

  if (childOrganizationIds.some(childOrganizationId => !childIds.has(childOrganizationId))) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Selected organizations must be direct child organizations',
    });
  }

  return { parentMemberEmail: parentMember.email, childIds: [...childIds].sort() };
}

/**
 * The target membership's role, or undefined when the user is not a member.
 * `UQ_organization_memberships_org_user` makes the row unique per
 * (organization, member).
 */
async function readOrgMemberRole(
  organizationId: string,
  memberId: string
): Promise<{ role: OrganizationRole } | undefined> {
  const [member] = await db
    .select({ role: organization_memberships.role })
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, memberId)
      )
    );
  return member;
}

/**
 * Writes the member's daily limit under the membership lock. The caller was cleared for
 * `admittedRole` on an unlocked read, so a role that changed since then refuses the write.
 */
async function updateLockedMemberLimit(
  organizationId: string,
  memberId: string,
  admittedRole: OrganizationRole,
  dailyUsageLimitUsd: number | null
): Promise<void> {
  await db.transaction(async tx => {
    await lockOrganizationMembershipMutation(tx, organizationId, memberId);
    const [member] = await tx
      .select({ role: organization_memberships.role })
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, organizationId),
          eq(organization_memberships.kilo_user_id, memberId)
        )
      )
      .for('update');
    if (!member) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'User is not a member of this organization',
      });
    }
    if (member.role !== admittedRole) throw memberRoleChanged();
    await updateOrganizationUserLimit(organizationId, memberId, dailyUsageLimitUsd, 'daily', tx);
  });
}

function memberRoleChanged(): TRPCError {
  return new TRPCError({
    code: 'CONFLICT',
    message: 'Member role changed; retry the operation',
  });
}

/** The target membership plus the service-account flag used by the removal guard. */
async function readOrgMemberWithBotFlag(
  organizationId: string,
  memberId: string
): Promise<{ role: OrganizationRole; isBot: boolean } | undefined> {
  const [member] = await db
    .select({
      role: organization_memberships.role,
      isBot: kilocode_users.is_bot,
    })
    .from(organization_memberships)
    .innerJoin(kilocode_users, eq(kilocode_users.id, organization_memberships.kilo_user_id))
    .where(
      and(
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, memberId)
      )
    );
  return member;
}

export const organizationsMembersRouter = createTRPCRouter({
  listPublic: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead })
    .input(OrganizationIdInputSchema)
    .output(PublicOrganizationMembersSchema)
    .query(async ({ input }) => {
      return await getPublicOrganizationMembers(input.organizationId, readDb);
    }),

  /**
   * Members whose name has a word starting with `query`, with name and avatar
   * only. Unlike the other member procedures, it requires the caller's own
   * membership: Kilo admins and parent-organization admins get no elevation.
   */
  search: baseProcedure
    .input(OrganizationIdInputSchema.extend({ query: OrganizationMemberSearchQuerySchema }))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationTarget(ctx, input.organizationId);
      await assertOrganizationSso(ctx, input.organizationId);
      const members = await findOrganizationMembers(ctx.user.id, input.organizationId, {
        query: input.query,
      });
      if (!members) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You are not a member of this organization',
        });
      }
      return { members };
    }),

  update: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(UpdateMemberSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, memberId, role, dailyUsageLimitUsd } = input;

      // Prevent users from changing their own role.
      if (role !== undefined && user.id === memberId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You cannot change your own role',
        });
      }

      // Prevent users from modifying or removing their own daily usage limit.
      if (dailyUsageLimitUsd !== undefined && user.id === memberId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You cannot change your own daily usage limit',
        });
      }

      // Limit-only update.
      if (role === undefined) {
        if (dailyUsageLimitUsd !== undefined) {
          const targetMember = await readOrgMemberRole(organizationId, memberId);
          if (!targetMember) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'User is not a member of this organization',
            });
          }

          // An owner's limit is part of the owner's membership, so only an owner may set it.
          const authority = await requireOwnerAuthority(ctx, organizationId, {
            currentRole: targetMember.role,
          });
          await withOwnerAuthorityAudit(
            ctx,
            organizationId,
            'members.update',
            authority,
            { memberKiloUserId: memberId },
            () =>
              updateLockedMemberLimit(
                organizationId,
                memberId,
                targetMember.role,
                dailyUsageLimitUsd
              )
          );
        }
        return successResult({ updated: 'limit' });
      }

      const targetMember = await readOrgMemberRole(organizationId, memberId);
      if (!targetMember) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'User is not a member of this organization',
        });
      }

      // Only an owner may grant the owner role or change an existing owner's
      // role; admins match owners everywhere else. Checked before the audited
      // write, so a caller refused here is never recorded as an admin bypass.
      await requireOwnerAuthority(ctx, organizationId, {
        currentRole: targetMember.role,
        nextRole: role,
      });

      // The decision above used an unlocked read. The held plan locks the
      // membership and rechecks the same authority against the locked role, so
      // a target promoted to owner before the plan cannot be demoted by an
      // admin who was cleared only for the former role.
      let lockedHeldRoles: OrganizationRole[] | undefined;

      return runElevatedOrganizationWrite(
        ctx,
        {
          organizationId,
          requiredRoles:
            targetMember.role === 'owner' || role === 'owner'
              ? ['owner']
              : ORGANIZATION_MANAGE_ROLES,
          action: 'organization.member.role.update',
          message: `Changed member role from ${targetMember.role} to ${role}`,
          metadata: { memberKiloUserId: memberId, previousRole: targetMember.role, role },
          lateHeldRoles: () => lockedHeldRoles,
        },
        async () => {
          const updatedUser = await findUserById(memberId);
          const updatedUserEmail = updatedUser?.google_user_email || 'unknown';
          const addsSeat =
            updatedUser?.is_bot !== true &&
            !inviteConsumesSeat(targetMember.role) &&
            inviteConsumesSeat(role);

          const updateResult = await updateUserRoleInOrganization(organizationId, memberId, role, {
            authorization: {
              actorId: user.id,
              // Invites take this lock before touching organization rows. A stale
              // target role aborts below, so this decision cannot miss a promotion.
              beforeLock: addsSeat ? tx => lockOrganizationInvites(tx, organizationId) : undefined,
              async check(lockedRole, actorRoles, tx) {
                if (lockedRole !== targetMember.role) throw memberRoleChanged();
                const lockedAuthority = await requireOwnerAuthority(
                  ctx,
                  organizationId,
                  { currentRole: lockedRole, nextRole: role },
                  actorRoles
                );
                if (lockedAuthority.staffAdmitted) {
                  lockedHeldRoles = [...new Set(actorRoles.map(row => row.role))];
                }
                if (addsSeat) {
                  try {
                    await assertInviteSeatCapacity(tx, organizationId, role);
                  } catch (error) {
                    if (
                      error instanceof Error &&
                      error.message === ORGANIZATION_INVITE_SEAT_LIMIT_REACHED
                    ) {
                      throw new TRPCError({
                        code: 'PRECONDITION_FAILED',
                        message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
                      });
                    }
                    throw error;
                  }
                }
              },
            },
            async afterUpdate(tx) {
              // The limit shares the locked transaction, so no later promotion can precede it.
              if (dailyUsageLimitUsd !== undefined) {
                await updateOrganizationUserLimit(
                  organizationId,
                  memberId,
                  dailyUsageLimitUsd,
                  'daily',
                  tx
                );
              }
              await createAuditLog({
                action: 'organization.member.change_role',
                actor_email: user.google_user_email,
                actor_id: user.id,
                actor_name: user.google_user_name,
                details: {
                  id: 'member.role',
                  email: updatedUserEmail,
                  previous: targetMember.role,
                  next: role,
                },
                message: `Changed role for user ${updatedUserEmail} from ${targetMember.role} to ${role}`,
                organization_id: organizationId,
                tx,
              });
            },
          }).catch((error: unknown) => {
            if (error instanceof OrganizationRoleUpdateLimitError) {
              throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
            }
            throw error;
          });
          if (!updateResult.success) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'Failed to update user role' });
          }

          const revokedChildOrganizationIds = updateResult.revokedChildOrganizationIds ?? [];
          if (revokedChildOrganizationIds.length > 0) {
            const limitPostCommitInvalidation = pLimit(POST_COMMIT_INVALIDATION_CONCURRENCY);
            await Promise.all(
              revokedChildOrganizationIds.map(childOrganizationId =>
                limitPostCommitInvalidation(() =>
                  invalidateMemberSessionAccess(childOrganizationId, memberId)
                )
              )
            );
            await cleanupRemovedMemberInstances(
              memberId,
              organizationId,
              updateResult.destroyedInstances ?? []
            );
            await runAfterResponse(async () => {
              await cleanupRemovedClaudeProfilesForUser(memberId).catch(() => undefined);
            });
          }

          return successResult({ updated: 'role and limit' });
        }
      );
    }),
  // Not on the billing builder: for staff without a billing role its guard
  // would spend the operation proof before this resolver validates the request.
  setChildMemberships: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(SetChildMembershipsSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, memberId } = input;
      const childOrganizationIds = Array.from(new Set(input.childOrganizationIds));

      await requireBillingWriteAccess(ctx, organizationId);
      const directRole = await getDirectOrganizationRole(organizationId, user.id);
      const hasBillingRole = ORGANIZATION_BILLING_ROLES.some(role => role === directRole);
      if (!hasBillingRole) {
        // A caller the billing guard admits through an inherited role still
        // lacks the direct role this needs.
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'You do not have the required organizational role to access this feature',
        });
      }
      const targets = await readChildMembershipTargets(
        organizationId,
        memberId,
        childOrganizationIds
      );
      const { parentMemberEmail, childIds } = targets;

      const selectedChildOrganizationIds = new Set(childOrganizationIds);

      return runElevatedOrganizationWrite(
        ctx,
        {
          organizationId,
          // Mirrors the direct-membership check above.
          requiredRoles: ORGANIZATION_BILLING_ROLES,
          membershipScope: 'direct',
          action: 'organization.child_memberships.set',
          message: 'Changed child organization memberships',
          metadata: { memberKiloUserId: memberId },
        },
        async () => {
          // Acquire child invite locks in sorted organization-id order before any
          // membership or organization row locks so concurrent seat checks never
          // deadlock or oversubscribe a child organization.
          const selectedChildIds = childIds.filter(childId =>
            selectedChildOrganizationIds.has(childId)
          );
          const lockAddedChildInvites = async (tx: DrizzleTransaction) => {
            for (const childOrganizationId of selectedChildIds) {
              await lockOrganizationInvites(tx, childOrganizationId);
            }
          };
          const assertChildSeatCapacities = async (
            tx: DrizzleTransaction,
            addedCandidates: readonly string[]
          ) => {
            for (const childOrganizationId of addedCandidates) {
              try {
                await assertInviteSeatCapacity(tx, childOrganizationId, 'member');
              } catch (error) {
                if (
                  error instanceof Error &&
                  error.message === ORGANIZATION_INVITE_SEAT_LIMIT_REACHED
                ) {
                  throw new TRPCError({
                    code: 'PRECONDITION_FAILED',
                    message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
                  });
                }
                throw error;
              }
            }
          };
          // Locks the member's child-organization memberships in id order; answers which exist.
          const lockChildMemberships = async (tx: DrizzleTransaction) => {
            await lockOrganizationMembershipMutations(tx, childIds, memberId);

            const existingMemberships =
              childIds.length > 0
                ? await tx
                    .select({ organizationId: organization_memberships.organization_id })
                    .from(organization_memberships)
                    .where(
                      and(
                        eq(organization_memberships.kilo_user_id, memberId),
                        inArray(organization_memberships.organization_id, childIds)
                      )
                    )
                    .orderBy(organization_memberships.organization_id)
                : [];
            return new Set(existingMemberships.map(membership => membership.organizationId));
          };
          // Locks every membership this write removes in one ordered query. Only plain
          // members are removed from here, so any elevated row rejects the whole write.
          const lockRemovableMemberships = async (
            tx: DrizzleTransaction,
            removableChildIds: readonly string[]
          ) => {
            if (removableChildIds.length === 0) return new Set<string>();
            const lockedMemberships = await tx
              .select({
                organizationId: organization_memberships.organization_id,
                role: organization_memberships.role,
              })
              .from(organization_memberships)
              .where(
                and(
                  eq(organization_memberships.kilo_user_id, memberId),
                  inArray(organization_memberships.organization_id, [...removableChildIds])
                )
              )
              .orderBy(organization_memberships.organization_id)
              .for('update');
            if (lockedMemberships.some(membership => membership.role !== 'member')) {
              throw new TRPCError({
                code: 'FORBIDDEN',
                message: 'Elevated child team memberships must be managed in the child team',
              });
            }
            return new Set(lockedMemberships.map(membership => membership.organizationId));
          };
          const write = async (tx: DrizzleTransaction, held: boolean) => {
            // The audit rows name the parent organization, so read its display name
            // once here rather than repeating the parent id for every child.
            const [parentOrganization] = await tx
              .select({ name: organizations.name })
              .from(organizations)
              .where(eq(organizations.id, organizationId))
              .limit(1);
            const parentOrganizationName = parentOrganization?.name ?? organizationId;

            await lockAddedChildInvites(tx);
            const existingMemberships = await lockChildMemberships(tx);
            const addedCandidates = childIds.filter(
              childId =>
                selectedChildOrganizationIds.has(childId) && !existingMemberships.has(childId)
            );
            const removableCandidates = childIds.filter(
              childId =>
                !selectedChildOrganizationIds.has(childId) && existingMemberships.has(childId)
            );
            await assertChildSeatCapacities(tx, addedCandidates);
            const removableMemberships = await lockRemovableMemberships(tx, removableCandidates);

            const added = new Set<string>();
            for (const childOrganizationId of addedCandidates) {
              const wasAdded = await addUserToOrganization(
                childOrganizationId,
                memberId,
                'member',
                tx,
                { skipGroupPolicyRevision: true }
              );
              if (wasAdded) added.add(childOrganizationId);
            }

            // Acquire every affected policy lock in sorted order before bumping revisions
            // or removing memberships, so overlapping replacements never invert lock order.
            await lockOrganizationGroupPolicies(tx, [...addedCandidates, ...removableCandidates]);
            for (const childOrganizationId of addedCandidates) {
              if (!added.has(childOrganizationId)) continue;
              await bumpOrganizationGroupPolicyRevision(tx, childOrganizationId, memberId);
            }

            const removed: string[] = [];
            const removedInstances: Array<{
              organizationId: string;
              destroyedInstances: readonly RemovedMemberInstance[];
            }> = [];
            const effects: UserAuthorityEvent[] = [];
            const auditEntries: Parameters<typeof createAuditLogs>[0] = [];

            for (const childOrganizationId of childIds) {
              if (added.has(childOrganizationId)) {
                auditEntries.push({
                  action: 'organization.member.admin_add',
                  actor_email: user.google_user_email,
                  actor_id: user.id,
                  actor_name: user.google_user_name,
                  details: {
                    id: 'member.parentAdded',
                    email: parentMemberEmail,
                    parent: parentOrganizationName,
                  },
                  message: `Added parent organization member ${parentMemberEmail} as a member from parent organization ${organizationId}`,
                  organization_id: childOrganizationId,
                });
                continue;
              }
              if (selectedChildOrganizationIds.has(childOrganizationId)) continue;
              if (!removableMemberships.has(childOrganizationId)) continue;

              const result = await removeUserFromOrganization(
                childOrganizationId,
                memberId,
                user.id,
                tx,
                held
              );
              if (result.rowCount === 0) continue;
              effects.push(...result.effects);
              removedInstances.push({
                organizationId: childOrganizationId,
                destroyedInstances: result.destroyedInstances,
              });
              auditEntries.push({
                action: 'organization.member.remove',
                actor_email: user.google_user_email,
                actor_id: user.id,
                actor_name: user.google_user_name,
                details: {
                  id: 'member.parentRemoved',
                  email: parentMemberEmail,
                  parent: parentOrganizationName,
                },
                message: `Removed parent organization member ${parentMemberEmail} from child organization via parent organization ${organizationId}`,
                organization_id: childOrganizationId,
              });
              removed.push(childOrganizationId);
            }

            if (added.size > 0) {
              await clearOrganizationMembershipRemovals(tx, [...added], memberId);
            }
            if (auditEntries.length > 0) {
              await createAuditLogs(auditEntries, tx);
            }

            return {
              added: childOrganizationIds.filter(id => added.has(id)),
              removed,
              removedInstances,
              effects,
            };
          };

          // An enrolled member's removals commit under one prepared hold, one effect per
          // removal. With nothing to remove, the ordinary writer applies the additions; its
          // enqueue still refuses a removal that appears after the plan.
          const heldWrite = (await requiresWebAuthorityHold(memberId))
            ? await runHeldWebAuthorityMutation({
                subject: memberId,
                async plan(tx) {
                  await lockAddedChildInvites(tx);
                  const existingMemberships = await lockChildMemberships(tx);
                  const addedCandidates = childIds.filter(
                    childId =>
                      selectedChildOrganizationIds.has(childId) && !existingMemberships.has(childId)
                  );
                  const removableCandidates = childIds.filter(
                    childId =>
                      !selectedChildOrganizationIds.has(childId) && existingMemberships.has(childId)
                  );
                  await assertChildSeatCapacities(tx, addedCandidates);
                  const removableMemberships = await lockRemovableMemberships(
                    tx,
                    removableCandidates
                  );
                  await lockOrganizationGroupPolicies(tx, [
                    ...addedCandidates,
                    ...removableCandidates,
                  ]);
                  const removing: string[] = [];
                  const effects: UserAuthorityEvent[] = [];
                  for (const childOrganizationId of childIds) {
                    if (selectedChildOrganizationIds.has(childOrganizationId)) continue;
                    if (!existingMemberships.has(childOrganizationId)) continue;
                    if (!removableMemberships.has(childOrganizationId)) continue;
                    removing.push(childOrganizationId);
                    effects.push(
                      await membershipRemovedEvent(
                        tx,
                        organizationMembershipRemoval(childOrganizationId, memberId, user.id)
                      )
                    );
                  }
                  if (effects.length === 0) return null;
                  if (effects.length > AUTHORITY_HOLD_CHUNK_SIZE) {
                    throw new TRPCError({
                      code: 'PRECONDITION_FAILED',
                      message: `Cannot remove more than ${AUTHORITY_HOLD_CHUNK_SIZE} child organization memberships in a single request`,
                    });
                  }
                  return {
                    mutation: ['set-child-memberships', organizationId, memberId, ...removing],
                    effects,
                  };
                },
                async apply(tx) {
                  const value = await write(tx, true);
                  return { value, effects: value.effects };
                },
              })
            : null;
          const { added, removed, removedInstances } =
            heldWrite ?? (await withWebAuthorityWriter(tx => write(tx, false)));

          if (added.length > 0 || removed.length > 0) {
            invalidateProfileRedirectPathCache(memberId);
          }

          const limitPostCommitInvalidation = pLimit(POST_COMMIT_INVALIDATION_CONCURRENCY);
          await Promise.all(
            removedInstances.map(removal =>
              limitPostCommitInvalidation(async () => {
                const childOrganizationId = removal.organizationId;
                await invalidateOrganizationSessionAccess(memberId, childOrganizationId).catch(
                  () => undefined
                );
                await cleanupRemovedMemberInstances(
                  memberId,
                  childOrganizationId,
                  removal.destroyedInstances
                );
              })
            )
          );
          if (removed.length > 0) {
            invalidateOpenAiChatGptConnectorCache(memberId);
            await runAfterResponse(async () => {
              await cleanupRemovedClaudeProfilesForUser(memberId).catch(() => undefined);
            });
          }

          addAdminAuditMetadata({ addedOrganizationIds: added, removedOrganizationIds: removed });
          return successResult({ added, removed });
        }
      );
    }),
  remove: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(RemoveMemberSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, memberId } = input;

      const isSelfRemoval = user.id === memberId;
      if (isSelfRemoval) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You cannot remove yourself from the organization',
        });
      }

      const targetMember = await readOrgMemberWithBotFlag(organizationId, memberId);
      if (!targetMember) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'User is not a member of this organization',
        });
      }

      // Prevent removal of bot users
      if (targetMember.isBot) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Service account users cannot be removed',
        });
      }

      // Only an owner may act on an existing owner's membership; admins match

      // owners everywhere else.
      await requireOwnerAuthority(ctx, organizationId, { currentRole: targetMember.role });

      // The decision above used an unlocked read; the removal repeats it on the locked role.
      let lockedHeldRoles: OrganizationRole[] | undefined;

      return runElevatedOrganizationWrite(
        ctx,
        {
          organizationId,
          requiredRoles: targetMember.role === 'owner' ? ['owner'] : ORGANIZATION_MANAGE_ROLES,
          action: 'organization.member.remove',
          message: 'Removed member',

          metadata: { memberKiloUserId: memberId, previousRole: targetMember.role },
          lateHeldRoles: () => lockedHeldRoles,
        },
        async () => {
          const result = await removeUserFromOrganization(
            organizationId,
            memberId,
            user.id,
            undefined,
            false,
            {
              authorization: {
                actorId: user.id,
                async check(lockedRole, actorRoles) {
                  if (lockedRole !== targetMember.role) {
                    throw new TRPCError({
                      code: 'CONFLICT',
                      message: 'Member role changed; retry the operation',
                    });
                  }
                  const lockedAuthority = await requireOwnerAuthority(
                    ctx,
                    organizationId,
                    { currentRole: lockedRole },
                    actorRoles
                  );
                  if (lockedAuthority.staffAdmitted) {
                    lockedHeldRoles = [...new Set(actorRoles.map(row => row.role))];
                  }
                },
              },
            }
          ).catch((error: unknown) => {
            if (error instanceof OrganizationMembershipRemovalLimitError) {
              throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
            }
            throw error;
          });
          if (result.rowCount === 0) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Failed to remove user from organization',
            });
          }

          const removedUser = await findUserById(memberId);
          await createAuditLog({
            action: 'organization.member.remove',
            actor_email: user.google_user_email,
            actor_id: user.id,
            actor_name: user.google_user_name,
            details: {
              id: 'member.removed',
              email: removedUser?.google_user_email ?? 'unknown',
            },
            message: `Removed user ${removedUser?.google_user_email || 'unknown'}`,
            organization_id: organizationId,
          });

          return successResult({ updated: memberId });
        }
      );
    }),
  invite: organizationBillingMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(InviteMemberSchema)
    .mutation(async ({ input, ctx }) => {
      const { user } = ctx;
      const { organizationId, email, role } = input;

      // Members can be invited by any billing-capable role; elevated roles
      // require organization-management authority, and only an owner may invite
      // another owner.
      if (role !== 'member') {
        await requireOwnerAuthority(ctx, organizationId, { nextRole: role });
      }
      await enforceInviteEmailLimits(user.id, organizationId, email);

      // The invitee's address stays out of the audit log; inviting oneself
      // (turning elevation into lasting membership) is flagged explicitly.
      return runElevatedOrganizationWrite(
        ctx,
        {
          organizationId,
          requiredRoles:
            role === 'owner'
              ? ['owner']
              : role === 'member'
                ? ORGANIZATION_BILLING_ROLES
                : ORGANIZATION_MANAGE_ROLES,
          action: 'organization.member.invite',
          message: `Invited a user as ${role}`,
          metadata: {
            role,
            invitedEmailDomain: getLowerDomainFromEmail(email),
            invitedSelf: normalizeEmail(email) === normalizeEmail(user.google_user_email),
          },
        },
        async () => {
          const organization = await getOrganizationById(organizationId);
          if (!organization) {
            throw new TRPCError({
              code: 'NOT_FOUND',
              message: 'Organization not found',
            });
          }

          // Owners and Kilo admins can invite any role. Billing managers can invite members only.
          try {
            const result = await db.transaction(async tx => {
              // One lock orders everything an invitation does — the duplicate
              // lookup, the seat check and the insert — so two concurrent invites
              // for one address cannot both pass the lookup, and neither can take
              // the last free seat twice.
              await lockOrganizationInvites(tx, organizationId);
              // An existing member or an outstanding invitation answers first: a
              // full organization must not describe an address it already has as a
              // seat problem.
              await assertInviteeAddressIsAvailable(tx, organizationId, email);
              await assertInviteSeatCapacity(tx, organizationId, role);
              const invitation = await inviteUserToOrganization(
                organizationId,
                user.id,
                email,
                role,
                tx,
                // The duplicate lookup above runs before the seat check, so the
                // insert must not repeat it.
                { addressAlreadyChecked: true }
              );
              const acceptInviteUrl = getAcceptInviteUrl(invitation.token);

              await createAuditLog({
                action: 'organization.user.send_invite',
                actor_email: user.google_user_email,
                actor_id: user.id,
                actor_name: user.google_user_name,
                details: { id: 'invite.sent', email, role },
                message: `Invited ${email} as ${role}`,
                organization_id: organization.id,
                tx,
              });

              await enqueueInviteEmail(tx, {
                invitationId: invitation.id,
                payload: {
                  invitationId: invitation.id,
                  to: email,
                  organizationName: organization.name,
                  inviterName: user.google_user_name,
                  acceptInviteUrl,
                },
              });

              return { acceptInviteUrl, invitationId: invitation.id };
            });
            addAdminAuditMetadata({ invitationId: result.invitationId });

            return { ...result, emailStatus: 'pending' as const };
          } catch (error) {
            if (error instanceof OrganizationSsoDomainMismatchError) {
              throw new TRPCError({
                code: 'BAD_REQUEST',
                message: error.message,
              });
            }
            if (error instanceof Error) {
              if (error.message === 'User already has a pending invitation') {
                throw new TRPCError({
                  code: 'CONFLICT',
                  message: 'This email already has a pending invitation',
                });
              }
              if (error.message === 'User is already a member of this organization') {
                throw new TRPCError({
                  code: 'CONFLICT',
                  message: 'This user is already a member of this organization',
                });
              }
              if (error.message === CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER) {
                throw new TRPCError({
                  code: 'PRECONDITION_FAILED',
                  message: CHILD_ORGANIZATION_INVITE_REQUIRES_PARENT_MEMBER,
                });
              }
              if (error.message === ORGANIZATION_INVITE_SEAT_LIMIT_REACHED) {
                throw new TRPCError({
                  code: 'PRECONDITION_FAILED',
                  message: ORGANIZATION_INVITE_SEAT_LIMIT_REACHED,
                });
              }
              // The router already 404s an unknown organization before the
              // transaction; this mapping covers a row deleted between that check
              // and the invite write.
              if (error.message === ORGANIZATION_MISSING_MESSAGE) {
                throw new TRPCError({
                  code: 'NOT_FOUND',
                  message: ORGANIZATION_MISSING_MESSAGE,
                });
              }
              if (error.message === 'User must join this organization through SSO') {
                throw new TRPCError({
                  code: 'FORBIDDEN',
                  message: 'This user must join through your organization SSO provider',
                });
              }
              if (error.message === 'Organization SSO policy is misconfigured') {
                throw new TRPCError({
                  code: 'PRECONDITION_FAILED',
                  message: 'This organization has an invalid SSO configuration',
                });
              }
            }
            throw error;
          }
        }
      );
    }),
  deleteInvite: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(DeleteInviteSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, inviteId } = input;

      const [invitation] = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.id, inviteId),
            eq(organization_invitations.organization_id, organizationId)
          )
        )
        .limit(1);

      if (!invitation) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Invitation not found',
        });
      }

      // Owners can revoke any invitation; admins cannot revoke an owner invite,
      // which is a pending grant of owner authority.
      const ownerAuthority = await requireOwnerAuthority(ctx, organizationId, {
        currentRole: invitation.role,
      });

      return withOwnerAuthorityAudit(
        ctx,
        organizationId,
        'members.deleteInvite',
        ownerAuthority,
        { inviteRole: invitation.role },
        async () => {
          // Expire the invitation by setting expires_at to NOW, atomically with the audit.
          await db.transaction(async tx => {
            await tx
              .update(organization_invitations)
              .set({ expires_at: sql`NOW()` })
              .where(eq(organization_invitations.id, inviteId));

            // A revoked invitation must never produce a later invite email. Mark the
            // outbox row terminal and drop its PII and invite URL so the cron drain
            // skips it; the invitation row stays expired.
            await revokeInviteEmail(tx, inviteId);

            await createAuditLog({
              action: 'organization.user.revoke_invite',
              actor_email: ctx.user.google_user_email,
              actor_id: ctx.user.id,
              actor_name: ctx.user.google_user_name,
              details: { id: 'invite.revoked', email: invitation.email },
              message: `Revoked invitation for ${invitation.email}`,
              organization_id: organizationId,
              tx,
            });
          });

          return successResult({
            updated: inviteId,
          });
        }
      );
    }),
  resendInvite: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsMembersWrite })
    .input(ResendInviteSchema)
    .mutation(async ({ input, ctx }) => {
      const { organizationId, inviteId } = input;

      const [invitation] = await db
        .select()
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.id, inviteId),
            eq(organization_invitations.organization_id, organizationId)
          )
        )
        .limit(1);

      if (!invitation) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Invitation not found',
        });
      }

      // A revoked (expired) or already-accepted invitation must never be
      // resendable: resetting the outbox row would re-arm a terminal
      // invitation and let cron send mail for it. Refuse before touching the
      // outbox.
      if (new Date(invitation.expires_at).getTime() <= Date.now()) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This invitation has expired',
        });
      }
      if (invitation.accepted_at != null) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This invitation has already been accepted',
        });
      }

      // Owners can resend any invitation; admins cannot resend an owner invite,
      // which is a pending grant of owner authority.
      const ownerAuthority = await requireOwnerAuthority(ctx, organizationId, {
        currentRole: invitation.role,
      });
      await enforceInviteEmailLimits(ctx.user.id, organizationId, invitation.email);

      const [[organization], inviter] = await Promise.all([
        db
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, invitation.organization_id))
          .limit(1),
        findUserById(invitation.invited_by),
      ]);
      const organizationName = organization?.name ?? '';
      const inviterName = inviter?.google_user_name ?? ctx.user.google_user_name;

      return withOwnerAuthorityAudit(
        ctx,
        organizationId,
        'members.resendInvite',
        ownerAuthority,
        { inviteRole: invitation.role },
        async () => {
          // A resend starts a fresh link: the stored digest changes with the
          // URL, so the previous link stops working. One transaction rotates
          // the token and writes the new URL into the existing outbox row,
          // rather than inserting a second row. The reset fences on the
          // invitation still being valid and on the row not being mid-send, so
          // a concurrent revoke or send matches zero rows — refuse rather than
          // report a queued resend that never happened.
          const conflict = () =>
            new TRPCError({
              code: 'CONFLICT',
              message: 'This invitation can no longer be resent',
            });
          await db.transaction(async tx => {
            const token = randomUUID();
            const [rotated] = await tx
              .update(organization_invitations)
              .set({ token, token_hash: hashOrganizationInviteToken(token) })
              .where(
                and(
                  eq(organization_invitations.id, inviteId),
                  isNull(organization_invitations.accepted_at),
                  gt(organization_invitations.expires_at, sql`NOW()`)
                )
              )
              .returning({ id: organization_invitations.id });
            if (!rotated) throw conflict();
            // Throw inside the transaction: a null reset must roll back the
            // rotation so the previous invite link stays valid.
            const reset = await resetInviteEmailForResend(tx, inviteId, {
              invitationId: inviteId,
              to: invitation.email,
              organizationName,
              inviterName,
              acceptInviteUrl: getAcceptInviteUrl(token),
            });
            if (reset === null) {
              throw conflict();
            }
          });

          return successResult({
            updated: inviteId,
          });
        }
      );
    }),
});
