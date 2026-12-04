import type { inferRouterInputs } from '@trpc/server';
import * as z from 'zod';
import { PublicOrganizationMembersSchema } from '@kilocode/web-shared/lib/organizations/organization-types';
import type { usageAnalyticsRouter } from '@/routers/usage-analytics-router';
import {
  BreakdownInputSchema,
  BreakdownOutputSchema,
  CoverageInputSchema,
  CoverageOutputSchema,
  SummaryOutputSchema,
  TableInputSchema,
  TableOutputSchema,
  TimeseriesInputSchema,
  TimeseriesOutputSchema,
  UsageAnalyticsFiltersSchema,
} from '@/routers/usage-analytics-schemas';

const PARTIAL_HISTORY_ERROR_RESPONSES = {
  '412':
    'The range starts before built usage history and the account or organization existed before then, so the totals would be incomplete. The message names the coverage start. Set allowPartialHistory to accept partial totals.',
} as const;

const OrganizationMembersInputSchema = z.object({
  organizationId: z.uuid(),
});

export type TrpcOpenApiProcedure = {
  procedurePath: string;
  method: 'get' | 'post';
  tags: string[];
  summary: string;
  description?: string;
  errorResponses?: Partial<Record<'404' | '412', string>>;
  input: z.ZodType;
  output: z.ZodType;
};

type UsageAnalyticsProcedureKey = Extract<
  keyof inferRouterInputs<typeof usageAnalyticsRouter>,
  string
>;
type UsageAnalyticsOpenApiProcedure<Key extends UsageAnalyticsProcedureKey> =
  TrpcOpenApiProcedure & {
    procedurePath: `usageAnalytics.${Key}`;
  };

function usageAnalyticsProcedure<Key extends UsageAnalyticsProcedureKey>(
  procedure: UsageAnalyticsOpenApiProcedure<Key>
) {
  return procedure;
}

export const publicTrpcOpenApiProcedures = [
  usageAnalyticsProcedure({
    procedurePath: 'usageAnalytics.getCoverage',
    method: 'get',
    tags: ['Usage Analytics'],
    summary: 'Return the window of available usage history',
    description:
      'Returns the half-open window of built usage history. Every other usage analytics query is clamped to it; both bounds are null when no history is available yet. historyIncomplete says whether the caller, or the given organizations, existed before the window starts, so earlier usage is likely not shown yet.',
    input: CoverageInputSchema,
    output: CoverageOutputSchema,
  }),
  usageAnalyticsProcedure({
    procedurePath: 'usageAnalytics.getSummary',
    method: 'get',
    tags: ['Usage Analytics'],
    summary: 'Return aggregate KPI metrics',
    description:
      'Returns aggregate KPI metrics for the authenticated user or an accessible organization. Use this for summary cards and high-level totals.',
    errorResponses: PARTIAL_HISTORY_ERROR_RESPONSES,
    input: UsageAnalyticsFiltersSchema,
    output: SummaryOutputSchema,
  }),
  usageAnalyticsProcedure({
    procedurePath: 'usageAnalytics.getTimeseries',
    method: 'get',
    tags: ['Usage Analytics'],
    summary: 'Return usage analytics grouped into time buckets',
    description:
      'Returns usage analytics grouped into time buckets. An optional split dimension can include taskType or subtaskType, with missing or unrecognized values grouped as unknown.',
    errorResponses: PARTIAL_HISTORY_ERROR_RESPONSES,
    input: TimeseriesInputSchema,
    output: TimeseriesOutputSchema,
  }),
  usageAnalyticsProcedure({
    procedurePath: 'usageAnalytics.getBreakdown',
    method: 'get',
    tags: ['Usage Analytics'],
    summary: 'Return top usage values grouped by dimension',
    description:
      'Returns top usage values for a single selected dimension, including taskType and subtaskType. The total and percentages use the returned rows. Unrecognized or missing task values are grouped as unknown.',
    errorResponses: PARTIAL_HISTORY_ERROR_RESPONSES,
    input: BreakdownInputSchema,
    output: BreakdownOutputSchema,
  }),
  usageAnalyticsProcedure({
    procedurePath: 'usageAnalytics.getTable',
    method: 'get',
    tags: ['Usage Analytics'],
    summary: 'Return aggregated tabular usage rows',
    description:
      'Returns usage rows grouped by time bucket and up to three dimensions, including taskType and subtaskType. Missing or unrecognized task values are grouped as unknown.',
    errorResponses: PARTIAL_HISTORY_ERROR_RESPONSES,
    input: TableInputSchema,
    output: TableOutputSchema,
  }),
  {
    procedurePath: 'organizations.members.listPublic',
    method: 'get',
    tags: ['Organizations'],
    summary: 'Return organization members',
    description:
      'Returns active and invited members for an organization the authenticated user can access. Invite tokens and invite URLs are omitted from the response.',
    input: OrganizationMembersInputSchema,
    output: PublicOrganizationMembersSchema,
  },
] satisfies TrpcOpenApiProcedure[];
