import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_briefing_context_preferences,
  agent_briefing_preferences,
  agent_briefing_snapshots,
  cli_sessions_v2,
} from '@kilocode/db/schema';
import {
  briefingMaxDurationSecondsSchema,
  briefingPreferencesSchema,
  briefingSummaryStatusSchema,
  briefingTimezoneSchema,
  briefingWallClockSchema,
  DEFAULT_BRIEFING_SCHEDULE,
  type BriefingContext,
} from '@kilocode/app-shared/agent-briefing';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';
import {
  briefingContextSettingFromState,
  briefingContexts,
  formatBriefingPreferences,
  getBriefingPreferences,
  getBriefingReport,
  getBriefingSnapshotTarget,
  getBriefingSnapshotTargets,
  getBriefingSummaryStatus,
  listBriefings,
  loadBriefingOrganizationContext,
  loadBriefingPreferencesState,
  openBriefingReport,
  personalBriefingContext,
  saveBriefingPreferences,
  type BriefingContextPreferenceRow,
  type BriefingPreferencesRow,
  type BriefingSnapshotTarget,
  type BriefingTenantScope,
} from '@/lib/agent-briefing/store';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { filterOrganizationIdsBySso } from '@/lib/organizations/organization-sso-admission';
import { estimateBriefingSummary, verifyBriefingEstimate } from '@/lib/agent-briefing/summary';
import { nextBriefingTime } from '@/lib/agent-briefing/schedule';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
  signedOrganizationIdFromContext,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';

const reportInput = z.object({ reportId: z.uuid() });
const dismissBatchInput = z.object({ reportIds: z.array(z.uuid()).min(1).max(8) });
const safeguardInput = {
  model: z.string().min(1).max(200).optional(),
  maxSpendMicrodollars: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  maxDurationSeconds: briefingMaxDurationSecondsSchema.optional(),
};
/**
 * A stored briefing answers to its context's tenant in both directions: a
 * personal delegated grant never reads an organization briefing, and an
 * organization-bound credential never reads a personal one.
 */
async function assertBriefingTenant(
  ctx: TRPCContext,
  organizationId: string | null,
  options?: { membershipRole: OrganizationRole | null }
): Promise<void> {
  assertSignedOrganizationScope(ctx, organizationId ?? undefined);
  if (!organizationId) return;
  if (options) {
    if (!options.membershipRole) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Briefing context is no longer accessible',
      });
    }
    await ensureOrganizationAccess(ctx, organizationId, undefined, [
      { role: options.membershipRole },
    ]);
    return;
  }
  await ensureOrganizationAccess(ctx, organizationId);
}

function briefingTargetContextAccessible(target: BriefingSnapshotTarget): boolean {
  const expectedContextKey = target.organizationId ?? 'personal';
  return (
    target.contextKey === expectedContextKey &&
    (target.organizationId === null ||
      (target.organizationIsLive && target.membershipRole !== null))
  );
}

async function authorizeBriefingMutation(ctx: TRPCContext, reportId: string): Promise<void> {
  const target = await getBriefingSnapshotTarget(ctx.user.id, reportId);
  if (!briefingTargetContextAccessible(target)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Briefing context is no longer accessible',
    });
  }
  await assertBriefingTenant(ctx, target.organizationId, {
    membershipRole: target.membershipRole,
  });
}

/** The preferences tenant a credential may see, from its signed scope. */
function briefingTenant(ctx: TRPCContext): BriefingTenantScope | undefined {
  if (ctx.utsPersonalScopeOnly === true) return { kind: 'personal' };
  const signed = signedOrganizationIdFromContext(ctx);
  return signed === undefined ? undefined : { kind: 'organization', organizationId: signed };
}

/**
 * Drops organization contexts whose live effective SSO policy does not admit
 * the caller's verified SSO proof. Personal contexts stay untouched.
 */
async function filterBriefingContextsBySso(
  ctx: TRPCContext,
  contexts: readonly BriefingContext[]
): Promise<BriefingContext[]> {
  const organizationIds = [
    ...new Set(
      contexts
        .map(context => context.organizationId)
        .filter((organizationId): organizationId is string => organizationId !== null)
    ),
  ];
  if (organizationIds.length === 0) return [...contexts];
  const admitted = new Set(await filterOrganizationIdsBySso(ctx, organizationIds));
  return contexts.filter(
    context => context.organizationId === null || admitted.has(context.organizationId)
  );
}

export const agentBriefingRouter = createTRPCRouter({
  preferences: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(
      z
        .object({
          timezone: briefingTimezoneSchema.optional(),
          language: z.string().min(1).max(35).optional(),
        })
        .optional()
    )
    .output(briefingPreferencesSchema)
    .query(({ ctx, input }) =>
      getBriefingPreferences(ctx.user.id, input?.timezone, input?.language, briefingTenant(ctx))
    ),
  updatePreferences: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite })
    .input(
      z.object({
        timezone: briefingTimezoneSchema.optional(),
        initialTimezone: briefingTimezoneSchema.optional(),
        language: z.string().min(1).max(35).optional(),
        nightStart: briefingWallClockSchema.optional(),
        morningStart: briefingWallClockSchema.optional(),
        morningEnd: briefingWallClockSchema.optional(),
        notificationsEnabled: z.boolean().optional(),
      })
    )
    .output(briefingPreferencesSchema)
    .mutation(({ ctx, input }) => {
      if (briefingTenant(ctx) !== undefined) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Account-wide preferences require an unscoped credential',
        });
      }
      return saveBriefingPreferences(ctx.user.id, input);
    }),
  updateContextPreferences: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite })
    .input(
      z.object({
        organizationId: z.uuid().optional(),
        enabled: z.boolean(),
        timezone: briefingTimezoneSchema.optional(),
        language: z.string().min(1).max(35).optional(),
        ...safeguardInput,
        estimateToken: z.string().optional(),
      })
    )
    .output(briefingPreferencesSchema)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const tenant = briefingTenant(ctx);
      const [stateResult, ssoResult] = await Promise.allSettled([
        loadBriefingPreferencesState(ctx.user.id, tenant),
        input.organizationId ? assertOrganizationSso(ctx, input.organizationId) : Promise.resolve(),
      ]);
      if (stateResult.status === 'rejected') throw stateResult.reason;
      const state = stateResult.value;
      const current = briefingContextSettingFromState(state, input.organizationId);
      if (ssoResult.status === 'rejected') throw ssoResult.reason;
      const model = input.model ?? current.model;
      const maxSpendMicrodollars = input.maxSpendMicrodollars ?? current.maxSpendMicrodollars;
      const maxDurationSeconds = input.maxDurationSeconds ?? current.maxDurationSeconds;
      if (input.enabled) {
        if (!input.estimateToken)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Review the cost estimate before enabling scheduled summaries',
          });
        await verifyBriefingEstimate(input.estimateToken, {
          userId: ctx.user.id,
          context: current.context.id,
          model,
          maxSpendMicrodollars,
          maxDurationSeconds,
        });
        const estimate = await estimateBriefingSummary(
          ctx.user,
          {
            organizationId: input.organizationId,
            model,
            maxSpendMicrodollars,
            maxDurationSeconds,
          },
          { setting: current }
        );
        if (!estimate.canGenerate)
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: estimate.unavailableReason ?? 'Summary unavailable',
          });
      }
      const mutation = await db.transaction(async tx => {
        let preferenceRow: BriefingPreferencesRow | undefined;
        if (input.enabled) {
          const timezone = tenant === undefined ? (input.timezone ?? 'UTC') : 'UTC';
          const [inserted] = await tx
            .insert(agent_briefing_preferences)
            .values({
              kilo_user_id: ctx.user.id,
              timezone,
              next_run_at: nextBriefingTime(
                DEFAULT_BRIEFING_SCHEDULE.morningStart,
                timezone,
                new Date()
              ).toISOString(),
            })
            .onConflictDoNothing()
            .returning();
          preferenceRow = inserted;
        }
        if (tenant === undefined && input.language !== undefined) {
          const [updated] = await tx
            .update(agent_briefing_preferences)
            .set({ language: input.language, updated_at: new Date().toISOString() })
            .where(eq(agent_briefing_preferences.kilo_user_id, ctx.user.id))
            .returning();
          if (updated) preferenceRow = updated;
        }
        if (preferenceRow === undefined) {
          const [existing] = await tx
            .select()
            .from(agent_briefing_preferences)
            .where(eq(agent_briefing_preferences.kilo_user_id, ctx.user.id));
          preferenceRow = existing;
        }
        const values = {
          kilo_user_id: ctx.user.id,
          context_key: current.context.id,
          organization_id: input.organizationId ?? null,
          enabled: input.enabled,
          model,
          max_spend_microdollars: maxSpendMicrodollars,
          max_duration_seconds: maxDurationSeconds,
        };
        const [contextPreference]: BriefingContextPreferenceRow[] = await tx
          .insert(agent_briefing_context_preferences)
          .values(values)
          .onConflictDoUpdate({
            target: [
              agent_briefing_context_preferences.kilo_user_id,
              agent_briefing_context_preferences.context_key,
            ],
            set: values,
          })
          .returning();
        if (!input.enabled) {
          await tx
            .update(cli_sessions_v2)
            .set({ briefing_excerpt: null })
            .where(
              and(
                eq(cli_sessions_v2.kilo_user_id, ctx.user.id),
                input.organizationId
                  ? eq(cli_sessions_v2.organization_id, input.organizationId)
                  : isNull(cli_sessions_v2.organization_id),
                isNotNull(cli_sessions_v2.briefing_excerpt)
              )
            );
        }
        return { preferenceRow, contextPreference };
      });
      const settingsByContext = new Map(
        state.settings.map(setting => [setting.context_key, setting])
      );
      if (mutation.contextPreference)
        settingsByContext.set(mutation.contextPreference.context_key, mutation.contextPreference);
      return formatBriefingPreferences(
        {
          preferences: mutation.preferenceRow,
          contexts: state.contexts,
          settings: [...settingsByContext.values()],
        },
        'UTC',
        'en'
      );
    }),
  estimateSummary: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(z.object({ organizationId: z.uuid().optional(), ...safeguardInput }))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) await ensureOrganizationAccess(ctx, input.organizationId);
      return estimateBriefingSummary(ctx.user, input);
    }),
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(
      z
        .object({
          scope: z.enum(['all', 'personal', 'organization']).optional(),
          organizationId: z.uuid().optional(),
          cursor: z.uuid().optional(),
          limit: z.number().int().min(1).max(100).optional(),
          currentOnly: z.boolean().optional(),
        })
        .refine(
          value => value.scope !== 'organization' || value.organizationId !== undefined,
          'Organization scope requires organizationId'
        )
        .optional()
    )
    .query(async ({ ctx, input }) => {
      // The credential's signed tenant narrows the readable scopes in both
      // directions: a personal grant never lists organization briefings, and
      // an organization grant never lists personal ones through `all`.
      const scope = input?.scope ?? 'all';
      const tenant = briefingTenant(ctx);
      const personalOnly = tenant?.kind === 'personal';
      const signedOrganizationId =
        tenant?.kind === 'organization' ? tenant.organizationId : undefined;

      if (
        (personalOnly && scope === 'organization') ||
        (signedOrganizationId !== undefined && scope === 'personal')
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Organization does not match the credential',
        });
      }

      const validationOrganizationId =
        scope === 'personal'
          ? undefined
          : personalOnly
            ? input?.organizationId
            : (input?.organizationId ?? signedOrganizationId);
      assertSignedOrganizationScope(ctx, validationOrganizationId);

      if (personalOnly || scope === 'personal') {
        return listBriefings(
          ctx.user.id,
          { ...input, scope: 'personal', organizationId: undefined },
          { contexts: [personalBriefingContext] }
        );
      }

      const organizationId = signedOrganizationId ?? input?.organizationId;
      if (organizationId !== undefined) {
        const access = await loadBriefingOrganizationContext(ctx.user.id, organizationId);
        await ensureOrganizationAccess(
          ctx,
          organizationId,
          undefined,
          access ? [{ role: access.membershipRole }] : undefined
        );
        return listBriefings(
          ctx.user.id,
          { ...input, scope: 'organization', organizationId },
          { contexts: access ? [access.context] : [] }
        );
      }

      const contexts = await filterBriefingContextsBySso(ctx, await briefingContexts(ctx.user.id));
      return listBriefings(ctx.user.id, input, { contexts });
    }),
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(reportInput)
    .query(({ ctx, input }) =>
      getBriefingReport(ctx.user.id, input.reportId, {
        authorize: ({ context, membershipRole }) =>
          assertBriefingTenant(ctx, context.organizationId, { membershipRole }),
      })
    ),
  summaryStatus: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead, mcpExcluded: true })
    .input(reportInput)
    .output(briefingSummaryStatusSchema)
    .query(({ ctx, input }) =>
      getBriefingSummaryStatus(ctx.user.id, input.reportId, {
        authorize: ({ context, membershipRole }) =>
          assertBriefingTenant(ctx, context.organizationId, { membershipRole }),
      })
    ),
  open: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite, mcpExcluded: true })
    .input(reportInput)
    .mutation(({ ctx, input }) =>
      openBriefingReport(ctx.user.id, input.reportId, {
        authorize: ({ context, membershipRole }) =>
          assertBriefingTenant(ctx, context.organizationId, { membershipRole }),
      })
    ),
  read: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite })
    .input(reportInput)
    .mutation(async ({ ctx, input }) => {
      await authorizeBriefingMutation(ctx, input.reportId);
      await db
        .update(agent_briefing_snapshots)
        .set({ read_at: new Date().toISOString() })
        .where(
          and(
            eq(agent_briefing_snapshots.id, input.reportId),
            eq(agent_briefing_snapshots.kilo_user_id, ctx.user.id)
          )
        );
      return { success: true as const };
    }),
  dismiss: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite })
    .input(reportInput)
    .mutation(async ({ ctx, input }) => {
      await authorizeBriefingMutation(ctx, input.reportId);
      await db
        .update(agent_briefing_snapshots)
        .set({ dismissed_at: new Date().toISOString() })
        .where(
          and(
            eq(agent_briefing_snapshots.id, input.reportId),
            eq(agent_briefing_snapshots.kilo_user_id, ctx.user.id)
          )
        );
      return { success: true as const };
    }),
  dismissBatch: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingWrite, mcpExcluded: true })
    .input(dismissBatchInput)
    .mutation(async ({ ctx, input }) => {
      const uniqueIds = [...new Set(input.reportIds)];
      const targets = await getBriefingSnapshotTargets(ctx.user.id, uniqueIds);
      const missingIds: string[] = [];
      const forbiddenIds: string[] = [];
      const authorized: { id: string; organizationId: string | null }[] = [];
      for (const reportId of uniqueIds) {
        const target = targets.get(reportId.toLowerCase());
        if (!target) {
          missingIds.push(reportId);
          continue;
        }
        if (!briefingTargetContextAccessible(target)) {
          forbiddenIds.push(reportId);
          continue;
        }
        try {
          assertSignedOrganizationScope(ctx, target.organizationId ?? undefined);
        } catch (error) {
          if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
            forbiddenIds.push(reportId);
            continue;
          }
          throw error;
        }
        authorized.push({ id: reportId, organizationId: target.organizationId });
      }

      const organizationIds = [
        ...new Set(
          authorized
            .map(entry => entry.organizationId)
            .filter((organizationId): organizationId is string => organizationId !== null)
        ),
      ];
      const enforcesSso =
        (ctx.userBearerFamily === 'uts' && ctx.utsInteractiveSso !== undefined) ||
        ctx.browserSso !== undefined;
      let ssoForbidden: ReadonlySet<string> = new Set();
      if (organizationIds.length > 0 && enforcesSso) {
        const admitted = new Set(await filterOrganizationIdsBySso(ctx, organizationIds));
        ssoForbidden = new Set(
          organizationIds.filter(organizationId => !admitted.has(organizationId))
        );
      }

      const dismissedIds: string[] = [];
      for (const entry of authorized) {
        if (entry.organizationId !== null && ssoForbidden.has(entry.organizationId)) {
          forbiddenIds.push(entry.id);
          continue;
        }
        dismissedIds.push(entry.id);
      }

      if (dismissedIds.length > 0) {
        await db
          .update(agent_briefing_snapshots)
          .set({ dismissed_at: new Date().toISOString() })
          .where(
            and(
              inArray(agent_briefing_snapshots.id, dismissedIds),
              eq(agent_briefing_snapshots.kilo_user_id, ctx.user.id),
              isNull(agent_briefing_snapshots.dismissed_at),
              isNotNull(agent_briefing_snapshots.published_at)
            )
          );
      }

      return { dismissedIds, missingIds, forbiddenIds };
    }),
});
