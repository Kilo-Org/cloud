import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  OrganizationIdInputSchema,
  organizationMemberProcedure,
  organizationAdminMutationProcedure,
} from '@kilocode/web-shared/routers/organizations/utils';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { organizations, organization_recommendation_dismissals } from '@kilocode/db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import * as z from 'zod';
import {
  FEATURE_ADOPTION_KEYS,
  getOrganizationFeatureAdoption,
} from '@/lib/organizations/feature-adoption';
import {
  RECOMMENDATION_FEATURES,
  RECOMMENDATION_KEYS,
  getOrganizationRecommendations,
} from '@/lib/organizations/recommendations';
import { TRPCError } from '@trpc/server';
import {
  getCloudAgentSessionsPerDay,
  getCodeReviewsPerDay,
} from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  AdoptionInteractionsUnavailableError,
  getAgentInteractionsPerDay,
} from '@/lib/organizations/ai-adoption-interactions';
import {
  isBoundedReadError,
  withBoundedReplicaRead,
} from '@kilocode/web-shared/lib/organizations/bounded-replica-read';
import { roundAIAdoptionDateRange } from '@/lib/organizations/ai-adoption-date-range';
import { getOrComputeCachedAIAdoption } from '@/lib/organizations/ai-adoption-cache';
import {
  buildActivityDataMaps,
  generateDailyTimeseriesAndUserScores,
  calculateWeeklyTrends,
} from '@/lib/organizations/ai-adoption-calculations';

// The dashboard's longest period is a year; the margin covers calendar differences.
const MAX_ADOPTION_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

const UsageTimeseriesInputSchema = OrganizationIdInputSchema.extend({
  startDate: z.iso.datetime(),
  endDate: z.iso.datetime(),
}).refine(
  input => {
    const span = new Date(input.endDate).getTime() - new Date(input.startDate).getTime();
    return span >= 0 && span <= MAX_ADOPTION_RANGE_MS;
  },
  { message: 'The date range must be ascending and at most 400 days', path: ['endDate'] }
);

const FeatureAdoptionOutputSchema = z.object({
  checks: z.array(
    z.object({
      key: z.enum(FEATURE_ADOPTION_KEYS),
      title: z.string(),
      description: z.string(),
      adopted: z.boolean(),
      adoptedLabel: z.string(),
      notAdoptedLabel: z.string(),
      actionLabel: z.string(),
      actionUrl: z.string(),
    })
  ),
});

const RecommendationsOutputSchema = z.object({
  checks: FeatureAdoptionOutputSchema.shape.checks,
  recommendations: z.array(
    z.object({
      key: z.enum(RECOMMENDATION_KEYS),
      feature: z.enum(RECOMMENDATION_FEATURES),
      status: z.enum(['open', 'completed', 'dismissed']),
      title: z.string(),
      description: z.string(),
      actionLabel: z.string(),
      actionUrl: z.string(),
      severity: z.enum(['attention', 'suggestion']),
    })
  ),
});

const DismissRecommendationInputSchema = OrganizationIdInputSchema.extend({
  recommendationKey: z.enum(RECOMMENDATION_KEYS),
});

async function assertEnterprise(organizationId: string): Promise<void> {
  const rows = await readDb
    .select({ plan: organizations.plan })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (rows[0]?.plan !== 'enterprise') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Feature adoption reporting is available on the Enterprise plan.',
    });
  }
}

const AIAdoptionTimeseriesOutputSchema = z.object({
  timeseries: z.array(
    z.object({
      datetime: z.string().datetime(),
      // Null on a day with no member activity, so it shows as a gap rather than a zero score.
      frequency: z.number().nullable(),
      depth: z.number().nullable(),
      coverage: z.number().nullable(),
    })
  ),
  weeklyTrends: z
    .object({
      frequency: z.object({
        change: z.number(),
        trend: z.enum(['up', 'down', 'neutral']),
      }),
      depth: z.object({
        change: z.number(),
        trend: z.enum(['up', 'down', 'neutral']),
      }),
      coverage: z.object({
        change: z.number(),
        trend: z.enum(['up', 'down', 'neutral']),
      }),
      total: z.object({
        change: z.number(),
        trend: z.enum(['up', 'down', 'neutral']),
      }),
    })
    .nullable(),
  userScores: z.array(
    z.object({
      frequency: z.number(),
      depth: z.number(),
      coverage: z.number(),
      total: z.number(),
    })
  ),
  isNewOrganization: z.boolean(), // True if first activity was < 3 days ago
  // True when a source could not be read completely; the series above are empty.
  unavailable: z.boolean(),
});

const UNAVAILABLE_AI_ADOPTION = {
  timeseries: [],
  weeklyTrends: null,
  userScores: [],
  isNewOrganization: false,
  unavailable: true,
} satisfies z.infer<typeof AIAdoptionTimeseriesOutputSchema>;

async function computeAIAdoptionTimeseries(
  organizationId: string,
  startDate: string,
  endDate: string
): Promise<z.infer<typeof AIAdoptionTimeseriesOutputSchema>> {
  // Extend start date by 14 days for 7-day lookback window + week-over-week comparison
  const extendedStartDate = new Date(startDate);
  extendedStartDate.setUTCDate(extendedStartDate.getUTCDate() - 14);
  const extendedStartDateStr = extendedStartDate.toISOString();

  // Fetch all component data in parallel. Each query already restricts rows to
  // active human members, so inactive members never reach the calculations.
  const [agentInteractionsData, cloudAgentSessionsData, codeReviewsData] = await Promise.all([
    withBoundedReplicaRead(
      tx => getAgentInteractionsPerDay(organizationId, extendedStartDateStr, endDate, tx),
      { snapshot: true }
    ),
    withBoundedReplicaRead(tx =>
      getCloudAgentSessionsPerDay(organizationId, extendedStartDateStr, endDate, tx)
    ),
    withBoundedReplicaRead(tx =>
      getCodeReviewsPerDay(organizationId, extendedStartDateStr, endDate, tx)
    ),
  ]);

  // Build activity data maps
  const activityData = buildActivityDataMaps(
    agentInteractionsData,
    cloudAgentSessionsData,
    codeReviewsData
  );

  // Every user with any activity in the fetched window is an active member; members
  // without activity contribute nothing to scores, trends, or user scores.
  const members: Array<{ userId: string; email: string }> = [];
  const seenMemberIds = new Set<string>();
  const addMember = (userId: string | null) => {
    if (!userId || seenMemberIds.has(userId)) return;
    seenMemberIds.add(userId);
    members.push({ userId, email: '' });
  };
  for (const row of agentInteractionsData) addMember(row.userId);
  for (const row of cloudAgentSessionsData) addMember(row.userId);
  for (const row of codeReviewsData) addMember(row.userId);

  // Generate daily timeseries and per-user scores in one pass
  // The query range ends at the next hour boundary, which can be tomorrow's midnight.
  const seriesEnd = new Date(Math.min(new Date(endDate).getTime(), Date.now())).toISOString();
  const { timeseries: data, userScores: allUserScores } = generateDailyTimeseriesAndUserScores(
    startDate,
    seriesEnd,
    members,
    activityData
  );

  // Calculate trends
  const weeklyTrends = calculateWeeklyTrends(data);

  // Calculate per-user scores (anonymized - no identifying information)
  const userScores = allUserScores.filter(score => score.total > 0);

  // Check if this is a new organization (first activity < 3 days ago)
  // Look at the earliest activity across all data sources
  let firstActivityDateStr: string | null = null;
  const considerDate = (date: string | null | undefined) => {
    if (date && (firstActivityDateStr === null || date < firstActivityDateStr)) {
      firstActivityDateStr = date;
    }
  };
  for (const row of agentInteractionsData) considerDate(row.date);
  for (const row of cloudAgentSessionsData) considerDate(row.date);
  for (const row of codeReviewsData) considerDate(row.date);

  const firstActivityDate = firstActivityDateStr ? new Date(firstActivityDateStr) : null;
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

  const isNewOrganization = firstActivityDate ? firstActivityDate > threeDaysAgo : true;

  return {
    timeseries: data,
    weeklyTrends,
    userScores,
    isNewOrganization,
    unavailable: false,
  };
}

export const organizationsUsageDetailsRouter = createTRPCRouter({
  getFeatureAdoption: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema)
    .output(FeatureAdoptionOutputSchema)
    .query(async ({ input }) => {
      const adoption = await getOrganizationFeatureAdoption(input.organizationId);
      if (adoption.plan !== 'enterprise') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Feature adoption reporting is available on the Enterprise plan.',
        });
      }
      return { checks: adoption.checks };
    }),
  getRecommendations: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .input(OrganizationIdInputSchema)
    .output(RecommendationsOutputSchema)
    .query(async ({ input }) => {
      const result = await getOrganizationRecommendations(input.organizationId);
      if (result.plan !== 'enterprise') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Feature adoption reporting is available on the Enterprise plan.',
        });
      }
      return { checks: result.checks, recommendations: result.recommendations };
    }),
  dismissRecommendation: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(DismissRecommendationInputSchema)
    .mutation(async ({ ctx, input }) => {
      await assertEnterprise(input.organizationId);
      await db
        .insert(organization_recommendation_dismissals)
        .values({
          owned_by_organization_id: input.organizationId,
          recommendation_key: input.recommendationKey,
          dismissed_by_user_id: ctx.user.id,
        })
        .onConflictDoNothing({
          target: [
            organization_recommendation_dismissals.owned_by_organization_id,
            organization_recommendation_dismissals.recommendation_key,
          ],
        });
      return { dismissed: true };
    }),
  restoreRecommendation: organizationAdminMutationProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsWrite, utsOrganizationBound: true })
    .input(DismissRecommendationInputSchema)
    .mutation(async ({ input }) => {
      await assertEnterprise(input.organizationId);
      await db
        .delete(organization_recommendation_dismissals)
        .where(
          and(
            eq(
              organization_recommendation_dismissals.owned_by_organization_id,
              input.organizationId
            ),
            eq(organization_recommendation_dismissals.recommendation_key, input.recommendationKey)
          )
        );
      return { restored: true };
    }),
  getAIAdoptionTimeseries: organizationMemberProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.organizationsRead, utsOrganizationBound: true })
    .input(UsageTimeseriesInputSchema)
    .output(AIAdoptionTimeseriesOutputSchema)
    .query(async ({ input }) => {
      const { organizationId } = input;
      const { startDate, endDate } = roundAIAdoptionDateRange(input);
      const cacheKey = { organizationId, startDate, endDate };

      return await getOrComputeCachedAIAdoption(
        cacheKey,
        AIAdoptionTimeseriesOutputSchema,
        async () => {
          try {
            return await computeAIAdoptionTimeseries(organizationId, startDate, endDate);
          } catch (error) {
            if (error instanceof AdoptionInteractionsUnavailableError) {
              console.warn('AI adoption interactions unavailable', {
                organizationId,
                missingHour: error.missingHour,
              });
              return UNAVAILABLE_AI_ADOPTION;
            }
            if (!isBoundedReadError(error)) throw error;
            console.warn('AI adoption reads exceeded the replica bounds', {
              organizationId,
              error: error instanceof Error ? error.message : String(error),
            });
            return UNAVAILABLE_AI_ADOPTION;
          }
        },
        // The degraded result is never cached, so the next request retries the sources.
        { shouldCache: result => !result.unavailable }
      );
    }),
});
