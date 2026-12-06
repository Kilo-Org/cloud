import * as z from 'zod';

import { getCodeReviewAnalyticsDashboard } from '@/lib/code-reviews/analytics/db';
import { setReviewAnalyticsEnabled } from '@/lib/code-reviews/analytics/settings';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { createTRPCRouter, baseProcedure } from '@kilocode/web-shared/lib/trpc/init';
import { timedUsageQuery } from '@/lib/usage-query';
import type { OrganizationRole } from '@kilocode/app-shared/organizations';
import { ensureOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';

const DAY_IN_MS = 24 * 60 * 60 * 1000;

// The roles the dashboard reports as `canManage`, and so the only ones offered
// the toggle. `setEnabled` accepts the same set; an admin is not in it.
const ANALYTICS_MANAGE_ROLES = [
  'owner',
  'billing_manager',
] as const satisfies readonly OrganizationRole[];

const PlatformSchema = z.enum(['github', 'gitlab']);
const AnalyticsPeriodDaysSchema = z.union([z.literal(7), z.literal(30), z.literal(90)]);

const GetDashboardInputSchema = z.object({
  organizationId: z.uuid(),
  platform: PlatformSchema,
  periodDays: AnalyticsPeriodDaysSchema,
  repository: z.string().min(1).optional(),
});

const SetEnabledInputSchema = z.object({
  organizationId: z.uuid(),
  platform: PlatformSchema,
  enabled: z.boolean(),
});

export const codeReviewAnalyticsRouter = createTRPCRouter({
  getDashboard: baseProcedure.input(GetDashboardInputSchema).query(async ({ ctx, input }) => {
    const role = await ensureOrganizationAccess(ctx, input.organizationId);
    const owner = { type: 'org' as const, id: input.organizationId };
    const canManage = ANALYTICS_MANAGE_ROLES.some(allowed => allowed === role);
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
    await ensureOrganizationAccess(ctx, input.organizationId, ANALYTICS_MANAGE_ROLES);

    const enabled = await setReviewAnalyticsEnabled({
      owner: { type: 'org', id: input.organizationId },
      platform: input.platform,
      enabled: input.enabled,
      createdBy: ctx.user.id,
    });

    return { enabled };
  }),
});
