import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import {
  cli_sessions_v2,
  kilocode_users,
  organization_memberships,
  organizations,
  shared_cloud_agent_sessions,
} from '@kilocode/db/schema';
import {
  ensurableInternalBotAccount,
  FixedInternalBotInputSchema,
  GATEWAY_CI_BOT_SLUGS,
  type GatewayCiBot,
  INTERNAL_BOT_SLUG_PATTERN,
  INTERNAL_BOT_USER_ID_PATTERN,
  InternalBotAccountResponseSchema,
  isEnsurableInternalBotAccount,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  UTS_ENDPOINTS,
  UTS_INTERNAL_BOT_ACCOUNT_PATH,
} from '@kilocode/uts-contracts';
import {
  insertOrganizationUserLimitIfAbsent,
  updateOrganizationUserLimit,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { isAdminStepUpEnabled } from '@kilocode/web-shared/lib/config.server';
import { TRPCError } from '@trpc/server';

import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import * as z from 'zod';
import {
  ensureInternalBotUser,
  InternalBotUnusableError,
  listInternalBotUsers,
} from '@/lib/bot-users/bot-user-service';
import { CI_BOT_DEFAULT_DAILY_LIMIT_USD, CI_BOTS } from '@/lib/bot-users/types';
import {
  createRetiredInternalBotBlockedReason,
  isRetiredInternalBotBlockedReason,
} from '@kilocode/db/user-soft-delete-reasons';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { applyBlockedUserTransition, blockUser } from '@/lib/user/block';
import { revokeUserSessions } from '@/lib/user/session-revocation';
import {
  requiresWebAuthorityHold,
  runHeldWebAuthorityMutation,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  enqueueUserAuthority,
  revokeInternalReadProxyForSubjects,
  userAuthorityActor,
  webAuthorityEnabled,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  addAdminAuditMetadata,
  setAdminAuditTarget,
  setAdminAuditOutcome,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';

export const CreateInternalBotUserInputSchema = z.object({
  slug: z
    .string()
    .regex(
      INTERNAL_BOT_SLUG_PATTERN,
      'Slug must start with a lowercase letter or digit and use only a-z, 0-9 and hyphens (max 41)'
    ),
  displayName: z.string().trim().min(1).max(100),
  organizationId: z.string().uuid(),
});

export const RemoveInternalBotUserInputSchema = z.strictObject({
  userId: z
    .string()
    .regex(
      INTERNAL_BOT_USER_ID_PATTERN,
      'User id must be an internal bot id (bot-internal-<slug>)'
    ),
  reason: z.string().trim().min(1).max(200).optional(),
});

export const ProvisionCiBotsInputSchema = z.strictObject({
  limits: z
    .array(
      z.strictObject({
        bot: z.enum(GATEWAY_CI_BOT_SLUGS as [GatewayCiBot['slug'], ...GatewayCiBot['slug'][]]),
        dailyLimitUsd: z.number().min(0).max(2000),
      })
    )
    .max(CI_BOTS.length)
    .optional(),
  overwriteLimits: z.boolean().optional(),
});

async function ensureUtsBotAccount(bot: z.infer<typeof FixedInternalBotInputSchema>['bot']) {
  const response = await requestBotAccount(UTS_INTERNAL_BOT_ACCOUNT_PATH, { bot });
  if (response.status === 409) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Internal bot account is unusable in UTS',
    });
  }
  const uts =
    response.status === 200
      ? InternalBotAccountResponseSchema.safeParse(await response.json().catch(() => null))
      : null;
  if (!uts?.success) {
    throw new TRPCError({
      code: 'BAD_GATEWAY',
      message: 'UTS did not confirm internal bot provisioning',
    });
  }
  return uts.data;
}

async function requestBotAccount(path: string, input: object) {
  const token = await stsServiceToken('production', {
    audience: 'uts',
    scope: UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
  });
  return fetch(new URL(path, UTS_ENDPOINTS.production.issuer), {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
}

type InternalBotRemovalUser = {
  id: string;
  isBot: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  blockedAt: string | null;
  blockedReason: string | null;
};

type InternalBotRemovalOutcome = {
  blocked: boolean;
  newlyRetired: boolean;
  membershipsRemoved: number;
};

async function lockRemovableInternalBot(
  tx: DrizzleTransaction,
  userId: string
): Promise<InternalBotRemovalUser> {
  const [user] = await tx
    .select({
      id: kilocode_users.id,
      isBot: kilocode_users.is_bot,
      isAdmin: kilocode_users.is_admin,
      isSuperAdmin: kilocode_users.is_super_admin,
      blockedAt: kilocode_users.blocked_at,
      blockedReason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, userId))
    .for('update')
    .limit(1);
  if (!user) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Internal bot user not found' });
  }
  if (!user.isBot || user.isAdmin || user.isSuperAdmin) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Target account is not a removable internal bot user',
    });
  }
  return user;
}

function lockInternalBotMemberships(tx: DrizzleTransaction, userId: string) {
  // Lock and delete organization memberships before enqueuing UTS authority events so
  // lock order stays `kilocode_users -> organization_memberships -> uts_web_authority_versions`
  // (matching `ensureInternalBotUser` and `updateUserRoleInOrganization`).
  return tx
    .select({ organizationId: organization_memberships.organization_id })
    .from(organization_memberships)
    .where(eq(organization_memberships.kilo_user_id, userId))
    .orderBy(asc(organization_memberships.organization_id))
    .for('update');
}

async function retireInternalBotInTransaction(
  tx: DrizzleTransaction,
  params: {
    userId: string;
    retiredReason: string;
    actorId: string;
    revokedDeviceSessionIds: string[];
    block: () => Promise<boolean>;
    authorityMutationHandledByHold: boolean;
  }
): Promise<InternalBotRemovalOutcome> {
  const user = await lockRemovableInternalBot(tx, params.userId);
  const lockedMemberships = await lockInternalBotMemberships(tx, params.userId);
  const removedMemberships =
    lockedMemberships.length > 0
      ? await tx
          .delete(organization_memberships)
          .where(eq(organization_memberships.kilo_user_id, params.userId))
          .returning({ organizationId: organization_memberships.organization_id })
      : [];
  // Revoke any public links and shared sessions created by the bot so re-adding
  // the account to an organization cannot reactivate old share URLs.
  await tx
    .update(cli_sessions_v2)
    .set({ public_id: null })
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, params.userId), isNotNull(cli_sessions_v2.public_id))
    );
  await tx
    .update(shared_cloud_agent_sessions)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        eq(shared_cloud_agent_sessions.kilo_user_id, params.userId),
        isNull(shared_cloud_agent_sessions.revoked_at)
      )
    );
  const blocked = await params.block();
  const alreadyRetired = isRetiredInternalBotBlockedReason(user.blockedReason);
  if (!blocked && !alreadyRetired) {
    await tx
      .update(kilocode_users)
      .set({
        blocked_reason: params.retiredReason,
        blocked_at: user.blockedAt ?? new Date().toISOString(),
        blocked_by_kilo_user_id: params.actorId,
        api_token_pepper: sql`gen_random_uuid()::text`,
      })
      .where(eq(kilocode_users.id, params.userId));
    const fallbackRevokedDeviceSessionIds = await revokeUserSessions(tx, [params.userId], {
      stepUp: 'blocked',
      deviceSession: 'user_blocked',
    });
    params.revokedDeviceSessionIds.push(...fallbackRevokedDeviceSessionIds);
    if (!params.authorityMutationHandledByHold) {
      if (webAuthorityEnabled()) {
        await enqueueUserAuthority(tx, params.userId, {
          kind: 'revoke',
          body: {
            actor: userAuthorityActor(params.actorId, 'access-block'),
            reason: 'access_block',
          },
        });
      } else {
        await revokeInternalReadProxyForSubjects(tx, [params.userId], 'account_blocked');
      }
    }
  }
  return {
    blocked,
    newlyRetired: blocked || !alreadyRetired,
    membershipsRemoved: removedMemberships.length,
  };
}

export const adminInternalBotUsersRouter = createTRPCRouter({
  list: adminProcedure.query(() => listInternalBotUsers()),

  provisionCiBots: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.provision_ci_bots' } })
    .input(ProvisionCiBotsInputSchema)
    .mutation(async ({ input }) => {
      if (!isAdminStepUpEnabled()) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin step-up must be enabled' });
      }
      const organizationId = KILO_CI_BOT_PAYER_ORGANIZATION_ID;
      addAdminAuditMetadata({ organizationId, bots: CI_BOTS.map(bot => bot.slug) });

      const [organization] = await db
        .select({ id: organizations.id, requireSeats: organizations.require_seats })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Kilo organization not found' });
      }
      if (organization.requireSeats === true) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Kilo organization requires seats; CI bots must not consume seats',
        });
      }
      const requested = new Map(
        (input.limits ?? []).map(limit => [limit.bot, limit.dailyLimitUsd])
      );
      const bots = [];
      for (const bot of CI_BOTS) {
        const dailyLimitUsd = requested.get(bot.slug) ?? CI_BOT_DEFAULT_DAILY_LIMIT_USD[bot.slug];
        const result: {
          bot: GatewayCiBot['slug'];
          workload: string;
          accountId: string;
          cloud: 'created' | 'existing' | 'error';
          uts: 'ensured' | 'error' | 'skipped';
          limit: 'applied' | 'kept' | 'error' | 'skipped';
          dailyLimitUsd: number;
          error?: string;
        } = {
          bot: bot.slug,
          workload: bot.workload,
          accountId: bot.accountId,
          cloud: 'error',
          uts: 'skipped',
          limit: 'skipped',
          dailyLimitUsd,
        };
        try {
          const { created } = await ensureInternalBotUser({
            slug: bot.slug,
            displayName: `${bot.workload} bot`,
            organizationId,
          });
          result.cloud = created ? 'created' : 'existing';
        } catch (error) {
          result.error =
            error instanceof InternalBotUnusableError ? error.message : 'Cloud provisioning failed';
          bots.push(result);
          continue;
        }
        try {
          // Overwrite touches only the caps the operator explicitly sent; every other bot
          // keeps its established cap and only gains the default when it has none yet.
          if (input.overwriteLimits === true && requested.has(bot.slug)) {
            await updateOrganizationUserLimit(organizationId, bot.accountId, dailyLimitUsd);
            result.limit = 'applied';
          } else {
            result.limit = (await insertOrganizationUserLimitIfAbsent(
              organizationId,
              bot.accountId,
              dailyLimitUsd
            ))
              ? 'applied'
              : 'kept';
          }
        } catch {
          result.limit = 'error';
          result.error = 'Daily limit could not be applied';
          bots.push(result);
          continue;
        }
        try {
          const response = await requestBotAccount(UTS_INTERNAL_BOT_ACCOUNT_PATH, {
            bot: bot.slug,
          });
          const uts =
            response.status === 200
              ? InternalBotAccountResponseSchema.safeParse(await response.json().catch(() => null))
              : null;
          if (uts?.success) {
            result.uts = 'ensured';
          } else {
            result.uts = 'error';
            result.error =
              response.status === 409
                ? 'CI bot account is unusable in UTS'
                : 'UTS did not confirm CI bot provisioning';
          }
        } catch {
          result.uts = 'error';
          result.error = 'UTS did not confirm CI bot provisioning';
        }
        bots.push(result);
      }
      addAdminAuditMetadata({
        cloudOk: bots.filter(bot => bot.cloud !== 'error').length,
        cloudFailed: bots.filter(bot => bot.cloud === 'error').length,
        limitOk: bots.filter(bot => bot.limit === 'applied' || bot.limit === 'kept').length,
        limitFailed: bots.filter(bot => bot.limit === 'error').length,
        utsOk: bots.filter(bot => bot.uts === 'ensured').length,
        utsFailed: bots.filter(bot => bot.uts === 'error').length,
      });
      if (bots.some(bot => bot.error !== undefined)) {
        setAdminAuditOutcome({ outcome: 'failure', errorCode: 'batch_incomplete' });
      }
      return { organizationId, bots };
    }),

  // Only UTS is written. Cloud is the authority for the already-enrolled bot and payer.
  ensureInternalBot: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.ensure_internal_bot' } })
    .input(FixedInternalBotInputSchema)
    .mutation(async ({ input }) => {
      if (!isAdminStepUpEnabled()) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin step-up must be enabled' });
      }
      const target = ensurableInternalBotAccount(input.bot);
      setAdminAuditTarget(userActionTarget(target.userId));

      addAdminAuditMetadata({ bot: input.bot, organizationId: target.organizationId });
      const [eligible] = await db
        .select({ id: kilocode_users.id })
        .from(kilocode_users)
        .innerJoin(
          organization_memberships,
          eq(organization_memberships.kilo_user_id, kilocode_users.id)
        )
        .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
        .where(
          and(
            eq(kilocode_users.id, target.userId),
            eq(kilocode_users.google_user_email, target.email),
            eq(kilocode_users.is_bot, true),
            eq(kilocode_users.is_admin, false),
            eq(kilocode_users.is_super_admin, false),
            isNull(kilocode_users.blocked_at),
            isNull(kilocode_users.blocked_reason),
            eq(organizations.id, target.organizationId),
            isNull(organizations.deleted_at),
            eq(organization_memberships.role, 'member')
          )
        )
        .limit(1);
      if (!eligible) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Internal bot is not eligible in Cloud' });
      }
      const uts = await ensureUtsBotAccount(input.bot);
      addAdminAuditMetadata({
        utsAccountCreated: uts.accountCreated,
        utsMembershipCreated: uts.membershipCreated,
      });
      return {
        bot: input.bot,
        cloudEligible: true,
        role: 'member' as const,
        utsAccountCreated: uts.accountCreated,
        utsMembershipCreated: uts.membershipCreated,
      };
    }),

  create: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.create' } })
    .input(CreateInternalBotUserInputSchema)
    .mutation(async ({ input }) => {
      if ((GATEWAY_CI_BOT_SLUGS as readonly string[]).includes(input.slug)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Reserved CI bot slugs are provisioned through provisionCiBots',
        });
      }
      const fixed = FixedInternalBotInputSchema.safeParse({ bot: input.slug });
      const shouldEnsureInUts =
        fixed.success &&
        input.organizationId.toLowerCase() ===
          ensurableInternalBotAccount(fixed.data.bot).organizationId;
      if (shouldEnsureInUts && !isAdminStepUpEnabled()) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin step-up must be enabled' });
      }
      addAdminAuditMetadata({ slug: input.slug, organizationId: input.organizationId });
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Organization not found' });
      }
      try {
        const { user, created } = await ensureInternalBotUser(input);
        setAdminAuditTarget(userActionTarget(user.id));
        addAdminAuditMetadata({ created });
        if (shouldEnsureInUts && fixed.success) {
          const uts = await ensureUtsBotAccount(fixed.data.bot);
          addAdminAuditMetadata({
            utsAccountCreated: uts.accountCreated,
            utsMembershipCreated: uts.membershipCreated,
          });
          return {
            id: user.id,
            created,
            utsAccountCreated: uts.accountCreated,
          };
        }
        return { id: user.id, created };
      } catch (error) {
        if (error instanceof InternalBotUnusableError) {
          throw new TRPCError({ code: 'CONFLICT', message: error.message });
        }
        throw error;
      }
    }),

  remove: adminProcedure
    .meta({ adminAudit: { kind: 'declarative', action: 'internal_bot_user.remove' } })
    .input(RemoveInternalBotUserInputSchema)
    .mutation(async ({ input, ctx }) => {
      setAdminAuditTarget(userActionTarget(input.userId));
      if (isEnsurableInternalBotAccount(input.userId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Active fixed and CI internal bots cannot be removed while configured in code',
        });
      }
      const retiredReason = createRetiredInternalBotBlockedReason(input.reason);
      const revokedDeviceSessionIds: string[] = [];
      const actor = userAuthorityActor(ctx.user.id, 'access-block');
      const effects = [{ kind: 'revoke', body: { actor, reason: 'access_block' } }] as const;
      const retire = (
        tx: DrizzleTransaction,
        options: {
          block: () => Promise<boolean>;
          authorityMutationHandledByHold: boolean;
        }
      ) =>
        retireInternalBotInTransaction(tx, {
          userId: input.userId,
          retiredReason,
          actorId: ctx.user.id,
          revokedDeviceSessionIds,
          ...options,
        });

      let outcome: InternalBotRemovalOutcome;
      if (await requiresWebAuthorityHold(input.userId)) {
        const heldOutcome = await runHeldWebAuthorityMutation<InternalBotRemovalOutcome>({
          subject: input.userId,
          async plan(tx) {
            const user = await lockRemovableInternalBot(tx, input.userId);
            await lockInternalBotMemberships(tx, input.userId);
            if (isRetiredInternalBotBlockedReason(user.blockedReason)) return null;
            return {
              mutation: [
                'internal-bot-remove',
                user.id,
                retiredReason,
                user.blockedAt ?? null,
                user.blockedReason ?? null,
                ctx.user.id,
              ],
              effects,
            };
          },
          async apply(tx) {
            const value = await retire(tx, {
              block: async () => {
                const applied = await applyBlockedUserTransition(tx, {
                  kiloUserId: input.userId,
                  reason: retiredReason,
                  blockedByKiloUserId: ctx.user.id,
                });
                revokedDeviceSessionIds.push(...applied.revokedDeviceSessionIds);
                return applied.blocked;
              },
              authorityMutationHandledByHold: true,
            });
            return { value, effects };
          },
        });
        outcome =
          heldOutcome ??
          (await withWebAuthorityWriter(tx =>
            retire(tx, {
              block: async () => false,
              authorityMutationHandledByHold: false,
            })
          ));
      } else {
        outcome = await withWebAuthorityWriter(tx =>
          retire(tx, {
            block: () =>
              blockUser({
                kiloUserId: input.userId,
                reason: retiredReason,
                blockedByKiloUserId: ctx.user.id,
                dbOrTx: tx,
                revokedDeviceSessionIds,
              }),
            authorityMutationHandledByHold: false,
          })
        );
      }
      for (const sessionId of revokedDeviceSessionIds) {
        invalidateDeviceSession(sessionId);
      }
      if (outcome.newlyRetired || outcome.membershipsRemoved > 0) {
        await scheduleDeviceSessionRealtimeClose({ kiloUserId: input.userId });
      }
      addAdminAuditMetadata({
        blocked: outcome.blocked,
        newlyRetired: outcome.newlyRetired,
        retired: true,
        membershipsRemoved: outcome.membershipsRemoved,
      });
      return {
        id: input.userId,
        blocked: outcome.blocked,
        membershipsRemoved: outcome.membershipsRemoved,
      };
    }),
});
