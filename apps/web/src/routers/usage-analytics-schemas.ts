import * as z from 'zod';

import { MAX_USAGE_TABLE_LIMIT, USAGE_DIMENSION_FILTER_FIELDS } from '@kilocode/app-shared/utils';

/**
 * Upper bound on the orgs in an "All Organizations" aggregate (a parent plus
 * its children). Bounds this caller-controlled input so it cannot generate an
 * unbounded SQL `IN` clause, while staying well above any realistic two-level
 * org hierarchy so legitimate parents are never rejected. (Authorization is
 * batched into a fixed number of queries, so the cap need not be tight.)
 */
export const MAX_SCOPE_ORGANIZATION_IDS = 1_000;

/**
 * Upper bound on the values accepted in one dimension filter list (`features`,
 * `models`, `autoModels`, `modes`, `userIds`, `providers`,
 * `inferenceProviders`, `projects`, and each `excluded*` twin). The dashboard
 * filter picker offers at most 100 suggestions per dimension, so this leaves
 * ample room for any real selection.
 */
export const MAX_FILTER_VALUES = 500;

/**
 * Upper bound on breakdown rows for non-organization dimensions. The filter
 * suggestion popover requests this many rows, so it shares this cap with the
 * `BreakdownInputSchema` validation instead of hardcoding its own limit.
 */
export const MAX_BREAKDOWN_LIMIT = 100;

/** Default rows returned by a breakdown read. */
export const DEFAULT_BREAKDOWN_LIMIT = 15;

/** Upper bound on dimensions a table query can group by. */
export const MAX_TABLE_GROUP_BY = 3;

/** Upper bound on table rows one request can return. */
export { MAX_USAGE_TABLE_LIMIT as MAX_TABLE_LIMIT };

/** Default table rows returned when the caller does not ask for a limit. */
export const DEFAULT_TABLE_LIMIT = 1_000;

/** Default breakdown row limits the detailed dashboard requests per widget. */
export const DEFAULT_DASHBOARD_BREAKDOWN_LIMITS = {
  feature: 20,
  model: 10,
  project: 10,
  user: 10,
} as const;

/**
 * Upper bound on the length of one dimension filter value. Filter values are
 * feature, model, mode, provider and project identifiers plus user UUIDs; this
 * is well above any real identifier.
 */
export const MAX_FILTER_VALUE_LENGTH = 256;

/**
 * Pools the benchmark charges view renders at once. A caller's own benchmark
 * spend comes from pools they confirmed, so this is far above any realistic
 * count while keeping the grouped result bounded.
 */
export const MAX_BENCHMARK_POOLS = 100;

/**
 * Upper bound on the user ids resolved in one label-lookup request. The inline
 * dashboard lookup and the browser's `resolveOrgUsers` query both stay within
 * this cap so a large result set cannot build an unbounded SQL `IN` list or
 * legacy OAuth lookup.
 */
export const MAX_USER_LABEL_LOOKUP_IDS = 1_000;

/** Concrete models listed per pool before the rest are folded into one row. */
export const MAX_BENCHMARK_MODELS_PER_POOL = 20;

export const GranularitySchema = z.enum(['hour', 'day', 'week', 'month']);
export type Granularity = z.infer<typeof GranularitySchema>;

export const CostSourceSchema = z.enum(['cost', 'market']);
export type CostSource = z.infer<typeof CostSourceSchema>;

/** Published wherever a request can group by these dimensions; an enum value cannot carry `deprecated`. */
export const PROVIDER_DIMENSION_DESCRIPTION =
  '`provider` is deprecated: it is the gateway that relayed the request. Use `inferenceProvider`, the provider that served it.';

export const DimensionSchema = z
  .enum([
    'feature',
    'model',
    'mode',
    'user',
    'provider',
    'project',
    'autoModel',
    'inferenceProvider',
  ])
  .describe(PROVIDER_DIMENSION_DESCRIPTION);
export type Dimension = z.infer<typeof DimensionSchema>;

export const BreakdownDimensionSchema = z
  .enum([...DimensionSchema.options, 'organization'])
  .describe(PROVIDER_DIMENSION_DESCRIPTION);
export type BreakdownDimension = z.infer<typeof BreakdownDimensionSchema>;

export const MetricSchema = z.enum([
  'cost',
  'requests',
  'tokens',
  'inputTokens',
  'outputTokens',
  'errorRate',
  'avgLatencyMs',
  'avgGenerationTimeMs',
  'costPerRequest',
  'tokensPerRequest',
  'cacheHitRatio',
  'outputInputRatio',
]);
export type Metric = z.infer<typeof MetricSchema>;

/** Whether usage is attributed to a person or to a bot account, such as Code Reviewer or a service account. */
export const AccountTypeSchema = z.enum(['people', 'bots']);
export type AccountType = z.infer<typeof AccountTypeSchema>;

/** One dimension filter list, bounded by the shared count and length limits. */
const FilterValuesSchema = z
  .array(z.string().max(MAX_FILTER_VALUE_LENGTH))
  .max(MAX_FILTER_VALUES)
  .optional();

/** Filters on the gateway that relayed a request, kept for released mobile apps and API clients. */
const GatewayProviderFilterSchema = FilterValuesSchema.meta({
  deprecated: true,
  description:
    'Deprecated: matches the gateway that relayed the request. Use `inferenceProviders` or `excludedInferenceProviders`, which match the provider that served it.',
});

/**
 * One organization id, canonical lowercase. Query and row keys come from the
 * database's canonical spelling, so a request has to name the same spelling or
 * an upper-case UUID would silently match no organization. `overwrite` keeps the
 * field's UUID schema, which these public inputs publish as OpenAPI.
 */
const OrganizationIdSchema = z.uuid().overwrite(id => id.toLowerCase());

const FiltersShape = {
  startDate: z.iso.datetime(),
  endDate: z.iso.datetime(),
  granularity: GranularitySchema,
  costSource: CostSourceSchema.default('cost'),
  organizationId: OrganizationIdSchema.optional(),
  /**
   * Aggregate usage across multiple organizations (a parent org plus its
   * children). When set and non-empty, this takes precedence over
   * `organizationId` and is always treated as an org-wide view. The caller must
   * have owner/billing_manager access to every listed org.
   */
  organizationIds: z.array(OrganizationIdSchema).max(MAX_SCOPE_ORGANIZATION_IDS).optional(),
  personalScope: z.enum(['personal-only', 'include-orgs']).default('personal-only'),
  viewAs: z.enum(['self', 'org-wide']).default('self'),
  accountType: AccountTypeSchema.optional().describe(
    'Restrict organization-wide usage to people or to bot accounts. Ignored when the scope is a single user.'
  ),
  features: FilterValuesSchema,
  models: FilterValuesSchema,
  autoModels: FilterValuesSchema,
  modes: FilterValuesSchema,
  userIds: FilterValuesSchema,
  providers: GatewayProviderFilterSchema,
  inferenceProviders: FilterValuesSchema,
  projects: FilterValuesSchema,
  /**
   * Restrict the query to auto-routing benchmark charges (the reserved
   * `Auto-routing benchmarks / …` project namespace) instead of excluding them.
   * Ownership is still enforced from the usage rows' own user/organization
   * columns, so this selects a billing category, it does not widen scope.
   */
  benchmarkProjects: z.boolean().optional(),
  /**
   * Accept totals that leave out usage before the built history starts. By
   * default a request whose `startDate` is before `getCoverage`'s `startDate`
   * fails with `PRECONDITION_FAILED` when the account or organization existed
   * before then, because the totals would silently miss its earlier usage.
   */
  allowPartialHistory: z
    .boolean()
    .optional()
    .describe(
      'Accept totals that leave out usage before the built history starts. Without it, a startDate before getCoverage.startDate fails with PRECONDITION_FAILED when the account or organization existed before then.'
    ),
  excludedFeatures: FilterValuesSchema,
  excludedModels: FilterValuesSchema,
  excludedAutoModels: FilterValuesSchema,
  excludedModes: FilterValuesSchema,
  excludedUserIds: FilterValuesSchema,
  excludedProviders: GatewayProviderFilterSchema,
  excludedInferenceProviders: FilterValuesSchema,
  excludedProjects: FilterValuesSchema,
} as const;

/**
 * The include/exclude filter field names on `UsageAnalyticsFiltersSchema` for
 * every router dimension, re-exported from the shared mapping. The `satisfies`
 * check keeps the router schema aligned with every shared dimension.
 */
export const DIMENSION_FILTER_FIELDS = USAGE_DIMENSION_FILTER_FIELDS satisfies Record<
  Dimension,
  {
    include: keyof typeof FiltersShape;
    exclude: keyof typeof FiltersShape;
  }
>;

/** Half-open window refinement shared by every filters-derived input. */
export const refineUsageWindow = <T extends z.ZodType<{ startDate: string; endDate: string }>>(
  schema: T
) =>
  schema.refine(input => new Date(input.startDate).getTime() <= new Date(input.endDate).getTime(), {
    message: 'Start date must not be after end date',
    path: ['endDate'],
  });

/**
 * The unrefined filter object. A procedure that must derive a narrower input
 * (the benchmark charges view) extends this shape; `.omit()` and `.extend()`
 * cannot run on a refined schema, so the shared shape and the window refinement
 * stay separate instead of being derived from each other.
 */
export const UsageAnalyticsFiltersObjectSchema = z.object(FiltersShape);

/**
 * The window is half-open: `startDate` is inclusive and `endDate` is exclusive.
 * Equal boundaries stay valid; the query window may still span the containing
 * day or month bucket.
 */
export const UsageAnalyticsFiltersSchema = refineUsageWindow(UsageAnalyticsFiltersObjectSchema);
export type UsageAnalyticsFilters = z.infer<typeof UsageAnalyticsFiltersSchema>;

export const SummaryOutputSchema = z.object({
  costMicrodollars: z.number(),
  requestCount: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheWriteTokens: z.number(),
  cacheHitTokens: z.number(),
  errorCount: z.number(),
  cancelledCount: z.number(),
  freeRequestCount: z.number(),
  byokRequestCount: z.number(),
  totalLatencyMs: z.number(),
  totalGenerationTimeMs: z.number(),
  latencyCount: z.number(),
  generationTimeCount: z.number(),
  totalTokens: z.number(),
  distinctUsers: z.number(),
  distinctBots: z
    .number()
    .describe('How many of `distinctUsers` are bot accounts. 0 when the scope is a single user.'),
  errorRate: z.number(),
  avgLatencyMs: z.number(),
  avgGenerationTimeMs: z.number(),
  costPerRequest: z.number(),
  tokensPerRequest: z.number(),
  cacheHitRatio: z.number(),
  outputInputRatio: z.number(),
  effectiveGranularity: GranularitySchema,
});
export type SummaryOutput = z.infer<typeof SummaryOutputSchema>;

/** Longest window per granularity. Buckets grow with the span, so finer ones get shorter windows. */
const MAX_TIMESERIES_SPAN_DAYS: Record<Granularity, number> = {
  hour: 93,
  day: 3 * 366,
  week: 10 * 366,
  month: 10 * 366,
};

export const refineTimeseriesSpan = <
  T extends z.ZodType<{ startDate: string; endDate: string; granularity: Granularity }>,
>(
  schema: T
) =>
  schema.refine(
    input =>
      Date.parse(input.endDate) - Date.parse(input.startDate) <=
      MAX_TIMESERIES_SPAN_DAYS[input.granularity] * 86_400_000,
    { message: 'Date range is too long for this granularity', path: ['endDate'] }
  );

export const TimeseriesInputSchema = refineTimeseriesSpan(
  UsageAnalyticsFiltersSchema.extend({
    metric: MetricSchema,
    splitBy: DimensionSchema.optional(),
    /** Resolve user labels for a `user` split; the dashboard resolves them separately. */
    includeUserLabels: z.boolean().default(true),
  })
);

const TimeseriesPointSchema = z.object({
  datetime: z.string(),
  value: z.number(),
  label: z.string().optional(),
});

const ResolvedUserSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

export const TimeseriesOutputSchema = z.object({
  timeseries: z.array(TimeseriesPointSchema),
  effectiveGranularity: GranularitySchema,
});

/** Usage analytics timeseries, with optional inline user labels for a `user` split. */
export const UsageTimeseriesOutputSchema = TimeseriesOutputSchema.extend({
  users: z.array(ResolvedUserSchema).optional(),
});

export const BreakdownInputSchema = UsageAnalyticsFiltersSchema.extend({
  dimension: BreakdownDimensionSchema,
  metric: z.enum(['cost', 'requests', 'tokens']),
  limit: z.number().int().min(1).max(MAX_SCOPE_ORGANIZATION_IDS).default(DEFAULT_BREAKDOWN_LIMIT),
}).refine(input => input.dimension === 'organization' || input.limit <= MAX_BREAKDOWN_LIMIT, {
  message: `Limit cannot exceed ${MAX_BREAKDOWN_LIMIT} for this breakdown dimension`,
  path: ['limit'],
});

const BreakdownItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  value: z.number(),
  percentage: z.number(),
});

export const BreakdownOutputSchema = z.object({
  breakdown: z.array(BreakdownItemSchema),
  totalValue: z.number(),
  effectiveGranularity: GranularitySchema,
});

export const TableInputSchema = UsageAnalyticsFiltersSchema.extend({
  groupBy: z.array(DimensionSchema).max(MAX_TABLE_GROUP_BY),
  limit: z.number().int().min(1).max(MAX_USAGE_TABLE_LIMIT).default(DEFAULT_TABLE_LIMIT),
  /** Resolve user labels when grouped by `user`; the dashboard resolves them separately. */
  includeUserLabels: z.boolean().default(true),
});

const TableRowSchema = z.object({
  datetime: z.string(),
  dimensions: z.record(z.string(), z.string()),
  costMicrodollars: z.number(),
  requestCount: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheWriteTokens: z.number(),
  cacheHitTokens: z.number(),
  errorCount: z.number(),
});

export const TableOutputSchema = z.object({
  rows: z.array(TableRowSchema),
  effectiveGranularity: GranularitySchema,
});

/** Usage analytics table rows, with optional inline user labels when grouped by `user`. */
export const UsageTableOutputSchema = TableOutputSchema.extend({
  users: z.array(ResolvedUserSchema).optional(),
});

/**
 * The auto-routing benchmark charges view: the reserved benchmark project
 * namespace grouped into saved pools, each with its concrete-model split.
 *
 * Input is the ordinary analytics filter without `benchmarkProjects`, which the
 * procedure always applies itself so the view cannot accidentally widen to all
 * usage. Every other filter, including the project filters, still applies: with
 * a project filter that names a real workspace this view is correctly empty
 * rather than quietly ignoring the filter. `poolLimit` bounds the pool rows.
 *
 * Built from the unrefined filter object because `.omit()` rejects a schema
 * carrying refinements; the window refinement is re-applied here so this input
 * validates exactly like every other analytics request.
 */
export const BenchmarkChargesInputSchema = refineUsageWindow(
  UsageAnalyticsFiltersObjectSchema.omit({ benchmarkProjects: true }).extend({
    poolLimit: z.number().int().min(1).max(MAX_BENCHMARK_POOLS).default(MAX_BENCHMARK_POOLS),
  })
);

const BenchmarkModelChargeSchema = z.object({
  /** The usage `model` dimension; benchmark calls request the concrete model they dispatch. */
  model: z.string(),
  costMicrodollars: z.number(),
  requestCount: z.number(),
});

export const BenchmarkPoolChargeSchema = z.object({
  /** Full reserved-namespace project id: the stable key, unique per pool. */
  projectId: z.string(),
  /** Saved pool slug. */
  poolSlug: z.string(),
  /** Immutable saved-pool UUID, distinguishing a recreated slug. */
  routerId: z.string(),
  poolScope: z.enum(['user', 'org']),
  costMicrodollars: z.number(),
  requestCount: z.number(),
  /** Top concrete models by cost, at most `MAX_BENCHMARK_MODELS_PER_POOL`. */
  models: z.array(BenchmarkModelChargeSchema),
  /**
   * Charges for the pool's remaining models, folded so a wide pool stays
   * bounded. Derived by subtracting the listed models from the pool total, so
   * the pool row and its models always reconcile exactly.
   */
  otherModelsCostMicrodollars: z.number(),
  otherModelsRequestCount: z.number(),
});
export type BenchmarkPoolCharge = z.infer<typeof BenchmarkPoolChargeSchema>;

/**
 * The scope whose history `getCoverage` checks: the caller's own account by
 * default, or the organizations the dashboard shows. `organizationIds` takes
 * precedence, as in the analytics filters.
 */
export const CoverageInputSchema = z
  .object({
    organizationId: OrganizationIdSchema.optional(),
    organizationIds: z.array(OrganizationIdSchema).max(MAX_SCOPE_ORGANIZATION_IDS).optional(),
  })
  .optional();

/**
 * The half-open window of usage history every analytics query is clamped to:
 * `startDate` inclusive, `endDate` exclusive, usually after the current hour.
 * Both are null when no history is available. `historyIncomplete` is true when the
 * scope's account or organization already existed before the window starts, so
 * it likely has usage that is not built yet.
 */
export const CoverageOutputSchema = z.object({
  startDate: z.iso.datetime().nullable(),
  endDate: z.iso.datetime().nullable(),
  historyIncomplete: z.boolean(),
});
export type CoverageOutput = z.infer<typeof CoverageOutputSchema>;

export const BenchmarkChargesOutputSchema = z.object({
  /** `empty` means the caller has no benchmark charges in this window. */
  status: z.enum(['ok', 'empty']),
  totalCostMicrodollars: z.number(),
  totalRequestCount: z.number(),
  pools: z.array(BenchmarkPoolChargeSchema),
  /** More pools have charges than `poolLimit` showed, so the list is partial. */
  hasMorePools: z.boolean(),
});
export type BenchmarkChargesOutput = z.infer<typeof BenchmarkChargesOutputSchema>;

/**
 * One request for the widgets in the detailed usage dashboard that share the
 * same filters. The shared filters authorize once and plan the read once; each
 * widget's dimension and limit stay explicit so the consolidated response
 * matches the standalone procedures it replaces. Metric- and grouping-dependent
 * selectors stay optional so the web dashboard can fetch those separately
 * without invalidating the shared widgets.
 */
export const DashboardInputSchema = refineUsageWindow(
  UsageAnalyticsFiltersObjectSchema.omit({ benchmarkProjects: true }).extend({
    // Optional metric/grouping selectors let callers still request the full
    // consolidated payload. The web dashboard omits them so changing the
    // chart metric or grouping does not invalidate the other panels.
    metric: MetricSchema.optional(),
    splitBy: DimensionSchema.optional(),
    tableGroupBy: z.array(DimensionSchema).max(MAX_TABLE_GROUP_BY).optional(),
    tableLimit: z.number().int().min(1).max(MAX_USAGE_TABLE_LIMIT).default(DEFAULT_TABLE_LIMIT),
    featureLimit: z
      .number()
      .int()
      .min(1)
      .max(MAX_BREAKDOWN_LIMIT)
      .default(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.feature),
    modelLimit: z
      .number()
      .int()
      .min(1)
      .max(MAX_BREAKDOWN_LIMIT)
      .default(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.model),
    projectLimit: z
      .number()
      .int()
      .min(1)
      .max(MAX_BREAKDOWN_LIMIT)
      .default(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.project),
    userLimit: z
      .number()
      .int()
      .min(1)
      .max(MAX_BREAKDOWN_LIMIT)
      .default(DEFAULT_DASHBOARD_BREAKDOWN_LIMITS.user),
    includeUserBreakdown: z.boolean().default(false),
    includeProjectBreakdown: z.boolean().default(true),
    includeBenchmarkCharges: z.boolean().default(true),
    poolLimit: z.number().int().min(1).max(MAX_BENCHMARK_POOLS).default(MAX_BENCHMARK_POOLS),
  })
);
export type DashboardInput = z.infer<typeof DashboardInputSchema>;

/**
 * A failed widget read inside an otherwise successful consolidated dashboard
 * response. The failed widget carries empty data plus this error, so the other
 * panels still render.
 */
export const DashboardWidgetErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type DashboardWidgetError = z.infer<typeof DashboardWidgetErrorSchema>;

export const DashboardErrorsSchema = z.object({
  summary: DashboardWidgetErrorSchema.optional(),
  timeseries: DashboardWidgetErrorSchema.optional(),
  featureBreakdown: DashboardWidgetErrorSchema.optional(),
  modelBreakdown: DashboardWidgetErrorSchema.optional(),
  projectBreakdown: DashboardWidgetErrorSchema.optional(),
  userBreakdown: DashboardWidgetErrorSchema.optional(),
  benchmarkCharges: DashboardWidgetErrorSchema.optional(),
  table: DashboardWidgetErrorSchema.optional(),
  users: DashboardWidgetErrorSchema.optional(),
});
export type DashboardErrors = z.infer<typeof DashboardErrorsSchema>;

export const DashboardOutputSchema = z.object({
  summary: SummaryOutputSchema,
  /** Present when the caller supplied `metric`. */
  timeseries: TimeseriesOutputSchema.optional(),
  featureBreakdown: BreakdownOutputSchema,
  modelBreakdown: BreakdownOutputSchema,
  projectBreakdown: BreakdownOutputSchema,
  /** Present only when the caller asked for the org-wide user breakdown. */
  userBreakdown: BreakdownOutputSchema.optional(),
  benchmarkCharges: BenchmarkChargesOutputSchema,
  /** Present when the caller supplied `tableGroupBy`. */
  table: TableOutputSchema.optional(),
  /** Labels resolved for the user breakdown and any user-grouped/split results. */
  users: z.array(ResolvedUserSchema),
  /** Per-widget failures; omitted when every requested widget succeeded. */
  errors: DashboardErrorsSchema.optional(),
});
export type DashboardOutput = z.infer<typeof DashboardOutputSchema>;
