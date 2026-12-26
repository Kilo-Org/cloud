import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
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
  briefingReportSchema,
  DEFAULT_BRIEFING_SCHEDULE,
  type BriefingContext,
} from '@kilocode/app-shared/agent-briefing';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';
import {
  admitsSsoPolicy,
  browserSsoProof,
  interactiveSsoProof,
  NO_SSO_PROOF,
  type SsoProof,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  briefingContextSettingFromState,
  briefingContexts,
  formatBriefingPreferences,
  getBriefingPreferences,
  getBriefingReport,
  getBriefingSnapshotTarget,
  listBriefings,
  loadBriefingPreferencesState,
  saveBriefingPreferences,
  type BriefingContextPreferenceRow,
  type BriefingPreferencesRow,
  type BriefingTenantScope,
} from '@/lib/agent-briefing/store';
import {
  assertOrganizationSso,
  resolveEffectiveOrganizationSsoPolicies,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { estimateBriefingSummary, verifyBriefingEstimate } from '@/lib/agent-briefing/summary';
import { nextBriefingTime } from '@/lib/agent-briefing/schedule';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';

const timezoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(value => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, 'Invalid timezone');
const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const reportInput = z.object({ reportId: z.uuid() });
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

async function authorizeBriefingMutation(ctx: TRPCContext, reportId: string): Promise<void> {
  const target = await getBriefingSnapshotTarget(ctx.user.id, reportId);
  const expectedContextKey = target.organizationId ?? 'personal';
  if (
    target.contextKey !== expectedContextKey ||
    (target.organizationId !== null &&
      (!target.organizationIsLive || target.membershipRole === null))
  ) {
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
  const signed = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
  return signed === undefined ? undefined : { kind: 'organization', organizationId: signed };
}

function briefingSsoProof(ctx: TRPCContext): SsoProof {
  if (ctx.userBearerFamily === 'uts') {
    // A UTS bearer never borrows browser-session proof; only an interactive UTS
    // bearer carries SSO provenance, and its absence is no proof at all.
    if (ctx.utsInteractiveSso === undefined) return NO_SSO_PROOF;
    return interactiveSsoProof({
      amr: ctx.utsInteractiveSso.amr,
      tokenOrganizationId: ctx.signedOrganizationId,
      workosOrganizationId: ctx.utsInteractiveSso.ssoOrganizationId,
    });
  }
  if (ctx.browserSso !== undefined) {
    return browserSsoProof({
      kiloSourceOrganizationId: ctx.browserSso.ssoOrganizationId,
      workosOrganizationId: ctx.browserSso.workosOrganizationId,
    });
  }
  return NO_SSO_PROOF;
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
        .map(organizationId => organizationId.toLowerCase())
    ),
  ];
  if (organizationIds.length === 0) return [...contexts];
  let policies: Map<string, EffectiveOrganizationSsoPolicy>;
  try {
    policies = await resolveEffectiveOrganizationSsoPolicies(organizationIds);
  } catch {
    throw new TRPCError({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  }
  const proof = briefingSsoProof(ctx);
  return contexts.filter(context => {
    if (context.organizationId === null) return true;
    const policy = policies.get(context.organizationId.toLowerCase());
    return policy !== undefined && admitsSsoPolicy(policy, proof);
  });
}

export const agentBriefingRouter = createTRPCRouter({
  preferences: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(
      z
        .object({
          timezone: timezoneSchema.optional(),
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
        timezone: timezoneSchema.optional(),
        language: z.string().min(1).max(35).optional(),
        nightStart: timeSchema.optional(),
        morningStart: timeSchema.optional(),
        morningEnd: timeSchema.optional(),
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
        timezone: timezoneSchema.optional(),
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
    .output(z.object({ reports: z.array(briefingReportSchema), nextCursor: z.string().nullable() }))
    .query(async ({ ctx, input }) => {
      // The credential's signed tenant narrows the readable scopes in both
      // directions: a personal grant never lists organization briefings, and
      // an organization grant never lists personal ones through `all`.
      const scope = input?.scope ?? 'all';
      if (ctx.utsPersonalScopeOnly === true) {
        assertSignedOrganizationScope(
          ctx,
          scope === 'personal' ? undefined : input?.organizationId
        );
        if (scope === 'organization') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Organization does not match the credential',
          });
        }
        return listBriefings(ctx.user.id, {
          ...input,
          scope: 'personal',
          organizationId: undefined,
        });
      }
      const signedOrganizationId = ctx.signedOrganizationId ?? ctx.utsSignedOrganizationId;
      if (signedOrganizationId !== undefined) {
        if (scope === 'personal') {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Organization does not match the credential',
          });
        }
        assertSignedOrganizationScope(ctx, input?.organizationId ?? signedOrganizationId);
        await ensureOrganizationAccess(ctx, signedOrganizationId);
        return listBriefings(ctx.user.id, {
          ...input,
          scope: 'organization',
          organizationId: signedOrganizationId,
        });
      }
      assertSignedOrganizationScope(ctx, scope === 'personal' ? undefined : input?.organizationId);
      if (scope === 'personal') {
        return listBriefings(ctx.user.id, {
          ...input,
          scope: 'personal',
          organizationId: undefined,
        });
      }
      if (input?.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
        return listBriefings(ctx.user.id, input);
      }
      const contexts = await filterBriefingContextsBySso(ctx, await briefingContexts(ctx.user.id));
      return listBriefings(ctx.user.id, input, { contexts });
    }),
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.agentBriefingRead })
    .input(reportInput)
    .output(briefingReportSchema)
    .query(async ({ ctx, input }) => {
      const report = await getBriefingReport(ctx.user.id, input.reportId);
      await assertBriefingTenant(ctx, report.context.organizationId);
      return report;
    }),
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
});
