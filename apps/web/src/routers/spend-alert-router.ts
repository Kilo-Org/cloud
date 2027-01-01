import {
  NOTIFICATION_PREFERENCE_COLUMNS,
  NOTIFICATION_PREFERENCE_DEFAULTS,
} from '@kilocode/notifications';
import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';
import { sql } from 'drizzle-orm';
import { baseProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { user_notification_preferences, user_push_tokens } from '@kilocode/db/schema';
import {
  SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS,
  SPEND_ALERT_MAX_THRESHOLD_USD,
  SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS,
  SPEND_ALERT_MIN_THRESHOLD_USD,
  canManageOrganizationBilling,
  spendAlertRuleKindSchema,
  spendAlertWindowHoursSchema,
} from '@kilocode/app-shared/organizations';
import {
  assertSignedOrganizationScope,
  assertSignedOrganizationTarget,
  organizationAccessRole,
  resolveOrganizationAccessAndFetchOrg,
} from '@kilocode/web-shared/routers/organizations/utils';
import { loadEffectiveMembershipRowsWithOrganization } from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  MICRODOLLARS_PER_USD,
  readSpendAlertSettings,
  writeSpendAlertSettings,
  type SpendAlertRuleConfig,
  type SpendAlertScope,
  type SpendAlertRuleView,
} from '@/lib/spend-alerts/settings';

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const SpendAlertRuleInputSchema = z
  .object({
    kind: spendAlertRuleKindSchema,
    enabled: z.boolean(),
    /**
     * Rolling-window threshold in USD. Required for the threshold kind. The
     * lower bound matches the UI validators: a smaller positive value rounds to
     * a zero-microdollar threshold that fires on any spend and never clears.
     */
    threshold: z
      .number()
      .min(SPEND_ALERT_MIN_THRESHOLD_USD)
      .max(SPEND_ALERT_MAX_THRESHOLD_USD)
      .nullish(),
    windowHours: spendAlertWindowHoursSchema.nullish(),
    /** Anomaly multiplier in basis points (100 = 1x). Required for the anomaly kind. */
    multiplierBasisPoints: z
      .number()
      .int()
      .min(SPEND_ALERT_MIN_MULTIPLIER_BASIS_POINTS)
      .max(SPEND_ALERT_MAX_MULTIPLIER_BASIS_POINTS)
      .nullish(),
    emailEnabled: z.boolean(),
    pushEnabled: z.boolean(),
  })
  .superRefine((rule, ctx) => {
    if (rule.kind === 'threshold') {
      if (rule.threshold == null) {
        ctx.addIssue({ code: 'custom', message: 'A threshold rule needs a USD threshold.' });
      }
      if (rule.windowHours == null) {
        ctx.addIssue({ code: 'custom', message: 'A threshold rule needs a rolling window.' });
      }
    } else if (rule.multiplierBasisPoints == null) {
      ctx.addIssue({ code: 'custom', message: 'An anomaly rule needs a multiplier.' });
    }
  });

const SpendAlertRulesInputSchema = z.array(SpendAlertRuleInputSchema).superRefine((rules, ctx) => {
  const kinds = new Set(rules.map(rule => rule.kind));
  if (kindCount(rules, 'threshold') !== 1 || kindCount(rules, 'anomaly') !== 1) {
    ctx.addIssue({
      code: 'custom',
      message: 'Provide exactly one threshold rule and one anomaly rule.',
    });
  }
  if (kinds.size !== rules.length) {
    ctx.addIssue({ code: 'custom', message: 'Each rule kind may only appear once.' });
  }
});

function kindCount(
  rules: { kind: SpendAlertRuleConfig['kind'] }[],
  kind: SpendAlertRuleConfig['kind']
) {
  return rules.filter(rule => rule.kind === kind).length;
}

const OrganizationIdSchema = z.uuid().transform(id => id.toLowerCase());

const GetInputSchema = z.object({
  organizationId: OrganizationIdSchema.optional(),
});

const SaveInputSchema = z.object({
  organizationId: OrganizationIdSchema.optional(),
  enabled: z.boolean(),
  rules: SpendAlertRulesInputSchema,
});

const SpendAlertSpendSchema = z.object({
  spend24hMicrodollars: z.number(),
  spend7dMicrodollars: z.number(),
  baselineHourlyMicrodollars: z.number().nullable(),
});

const SpendAlertRuleOutputSchema = z.object({
  kind: spendAlertRuleKindSchema,
  enabled: z.boolean(),
  /** Rolling-window threshold in USD. */
  threshold: z.number().nullable(),
  windowHours: z.number().nullable(),
  multiplierBasisPoints: z.number().nullable(),
  emailEnabled: z.boolean(),
  pushEnabled: z.boolean(),
  firing: z.boolean(),
});

const SpendAlertOutputSchema = z.object({
  scope: z.enum(['personal', 'organization']),
  scopeName: z.string(),
  canManage: z.boolean(),
  /** The viewer's own mobile notification category, the push delivery gate. */
  pushCategoryEnabled: z.boolean(),
  /** True when the viewer has no registered mobile device, so push cannot reach them. */
  pushChannelBlocked: z.boolean(),
  // Absent for a caller who may see the scope but not manage its settings: that
  // is the non-retryable state the surface renders as absence.
  enabled: z.boolean().optional(),
  /** Optional on the wire so older clients keep parsing the additive field. */
  hasSettings: z.boolean().optional(),
  rules: z.array(SpendAlertRuleOutputSchema).optional(),
  spend: SpendAlertSpendSchema.optional(),
});

type SpendAlertOutput = z.infer<typeof SpendAlertOutputSchema>;

// ---------------------------------------------------------------------------
// Mapping between the wire (USD) and the stored (microdollars) representation
// ---------------------------------------------------------------------------

function toWireRule(rule: SpendAlertRuleView): z.infer<typeof SpendAlertRuleOutputSchema> {
  return {
    kind: rule.kind,
    enabled: rule.enabled,
    threshold:
      rule.thresholdMicrodollars == null ? null : rule.thresholdMicrodollars / MICRODOLLARS_PER_USD,
    windowHours: rule.windowHours,
    multiplierBasisPoints: rule.multiplierBasisPoints,
    emailEnabled: rule.emailEnabled,
    pushEnabled: rule.pushEnabled,
    firing: rule.firing,
  };
}

function toStoredRule(rule: z.infer<typeof SpendAlertRuleInputSchema>): SpendAlertRuleConfig {
  return {
    kind: rule.kind,
    enabled: rule.enabled,
    thresholdMicrodollars:
      rule.threshold == null ? null : Math.round(rule.threshold * MICRODOLLARS_PER_USD),
    windowHours: rule.windowHours ?? null,
    multiplierBasisPoints: rule.multiplierBasisPoints ?? null,
    emailEnabled: rule.emailEnabled,
    pushEnabled: rule.pushEnabled,
  };
}

// ---------------------------------------------------------------------------
// Read helpers
// ---------------------------------------------------------------------------

async function readViewerPushStatus(userId: string): Promise<{
  pushCategoryEnabled: boolean;
  pushChannelBlocked: boolean;
}> {
  const { rows } = await db.execute<{
    categoryEnabled: boolean | null;
    hasPushToken: boolean;
  }>(sql`
    SELECT
      (
        SELECT ${user_notification_preferences[NOTIFICATION_PREFERENCE_COLUMNS.spendAlerts]}
        FROM ${user_notification_preferences}
        WHERE ${user_notification_preferences.user_id} = ${userId}
        LIMIT 1
      ) AS "categoryEnabled",
      EXISTS (
        SELECT 1
        FROM ${user_push_tokens}
        WHERE ${user_push_tokens.user_id} = ${userId}
      ) AS "hasPushToken"
  `);
  const row = rows[0];
  return {
    pushCategoryEnabled: row?.categoryEnabled ?? NOTIFICATION_PREFERENCE_DEFAULTS.spendAlerts,
    pushChannelBlocked: !row?.hasPushToken,
  };
}

async function resolveSpendAlertOrganizationAccess(
  ctx: Parameters<typeof resolveOrganizationAccessAndFetchOrg>[0],
  organizationId: string
): Promise<{ role: ReturnType<typeof organizationAccessRole>; scopeName: string }> {
  // Guard the tenant before reading memberships, so a credential bound to
  // another organization never reads this organization's rows.
  assertSignedOrganizationTarget(ctx, organizationId);
  const membershipRows = await loadEffectiveMembershipRowsWithOrganization(
    ctx.user.id,
    organizationId
  );
  const resolved = await resolveOrganizationAccessAndFetchOrg(ctx, organizationId, {
    auditReason: 'organization_access',
    membershipRows,
  });
  return {
    role: organizationAccessRole(ctx, resolved.access),
    scopeName: resolved.organization.name,
  };
}

function settingsPayload(
  settings: Awaited<ReturnType<typeof readSpendAlertSettings>>
): Pick<SpendAlertOutput, 'enabled' | 'hasSettings' | 'rules' | 'spend'> {
  return {
    enabled: settings.enabled,
    hasSettings: settings.hasSettings,
    rules: settings.rules.map(toWireRule),
    spend: settings.spend,
  };
}

// ---------------------------------------------------------------------------
// Router definition
// ---------------------------------------------------------------------------

export const spendAlertRouter = createTRPCRouter({
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingRead })
    .input(GetInputSchema)
    .output(SpendAlertOutputSchema)
    .query(async ({ input, ctx }): Promise<SpendAlertOutput> => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (!input.organizationId) {
        const scope: SpendAlertScope = { type: 'personal', userId: ctx.user.id };
        const [pushStatus, settings] = await Promise.all([
          readViewerPushStatus(ctx.user.id),
          readSpendAlertSettings(db, scope),
        ]);
        return {
          scope: 'personal',
          scopeName: ctx.user.google_user_name,
          canManage: true,
          ...pushStatus,
          ...settingsPayload(settings),
        };
      }

      // Any member may see who owns the scope; only a billing role sees the
      // settings themselves.
      const [{ role, scopeName }, pushStatus] = await Promise.all([
        resolveSpendAlertOrganizationAccess(ctx, input.organizationId),
        readViewerPushStatus(ctx.user.id),
      ]);
      const canManage = canManageOrganizationBilling(role);

      if (!canManage) {
        return {
          scope: 'organization',
          scopeName,
          canManage: false,
          ...pushStatus,
        };
      }

      const settings = await readSpendAlertSettings(db, {
        type: 'organization',
        organizationId: input.organizationId,
      });
      return {
        scope: 'organization',
        scopeName,
        canManage: true,
        ...pushStatus,
        ...settingsPayload(settings),
      };
    }),

  save: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsBillingWrite })
    .input(SaveInputSchema)
    .output(SpendAlertOutputSchema)
    .mutation(async ({ input, ctx }): Promise<SpendAlertOutput> => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      let scope: SpendAlertScope;
      let scopeName: string;

      if (input.organizationId) {
        const { role, scopeName: organizationName } = await resolveSpendAlertOrganizationAccess(
          ctx,
          input.organizationId
        );
        if (!canManageOrganizationBilling(role)) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You do not have permission to manage this organization’s spend alerts',
          });
        }
        scope = { type: 'organization', organizationId: input.organizationId };
        scopeName = organizationName;
      } else {
        scope = { type: 'personal', userId: ctx.user.id };
        scopeName = ctx.user.google_user_name;
      }

      await writeSpendAlertSettings(db, scope, {
        enabled: input.enabled,
        rules: input.rules.map(toStoredRule),
      });

      const [settings, pushStatus] = await Promise.all([
        readSpendAlertSettings(db, scope),
        readViewerPushStatus(ctx.user.id),
      ]);

      return {
        scope: scope.type,
        scopeName,
        canManage: true,
        ...pushStatus,
        ...settingsPayload(settings),
      };
    }),
});
