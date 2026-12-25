import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import * as z from 'zod';

import { getCodeReviewAnalyticsDashboard } from '@/lib/code-reviews/analytics/db';
import { setReviewAnalyticsEnabled } from '@/lib/code-reviews/analytics/settings';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { timedUsageQuery } from '@/lib/usage-query';
import {
  CODE_REVIEW_ANALYTICS_PERIOD_DAYS,
  CODE_REVIEW_ANALYTICS_PLATFORMS,
} from '@kilocode/app-shared/code-review';
import { ORGANIZATION_BILLING_ROLES } from '@kilocode/app-shared/organizations';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

const DAY_IN_MS = 24 * 60 * 60 * 1000;

const AnalyticsPeriodDaysSchema = z.union([
  z.literal(CODE_REVIEW_ANALYTICS_PERIOD_DAYS[0]),
  z.literal(CODE_REVIEW_ANALYTICS_PERIOD_DAYS[1]),
  z.literal(CODE_REVIEW_ANALYTICS_PERIOD_DAYS[2]),
]);

const GetDashboardInputSchema = z.object({
  organizationId: z.uuid(),
  platform: z.enum(CODE_REVIEW_ANALYTICS_PLATFORMS),
  periodDays: AnalyticsPeriodDaysSchema,
  repository: z.string().min(1).optional(),
});

const SetEnabledInputSchema = z.object({
  organizationId: z.uuid(),
  platform: z.enum(CODE_REVIEW_ANALYTICS_PLATFORMS),
  enabled: z.boolean(),
});

export const codeReviewAnalyticsRouter = createTRPCRouter({
  getDashboard: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.codeReviewsRead })
    .input(GetDashboardInputSchema)
    .query(async ({ ctx, input }) => {
      const role = await ensureOrganizationAccess(ctx, input.organizationId);
      const owner = { type: 'org' as const, id: input.organizationId };
      const canManage = role === 'owner' || role === 'billing_manager';
      const endDate = new Date();
      const startDate = new Date(endDate.getTime() - input.periodDays * DAY_IN_MS);

      return timedUsageQuery(
        {
          db: readDb,
          route: 'codeReviews.analytics.getDashboard',
          queryLabel: 'code_review_analytics_dashboard',
          scope: 'org',
          period: `last-${input.periodDays}-days`,
        },
        tx =>
          getCodeReviewAnalyticsDashboard({
            db: tx,
            owner,
            platform: input.platform,
            startDate: startDate.toISOString(),
            endDate: endDate.toISOString(),
            repository: input.repository,
            canManage,
          })
      );
    }),

  setEnabled: baseProcedure.input(SetEnabledInputSchema).mutation(async ({ ctx, input }) => {
    await ensureOrganizationAccess(ctx, input.organizationId, ORGANIZATION_BILLING_ROLES);

    const enabled = await setReviewAnalyticsEnabled({
      owner: { type: 'org', id: input.organizationId },
      platform: input.platform,
      enabled: input.enabled,
      createdBy: ctx.user.id,
    });

    return { enabled };
  }),
});
