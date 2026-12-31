import * as z from 'zod';
import {
  ConsumerCustomRoutingTableSchema,
  ConsumerRoutingTableSchema,
  EfficientModelPoolSchema,
  BenchmarkPairSchema,
  PoolEntrySchema,
  poolEntryKey,
  benchmarkPairKey,
} from './routing-table';
import { ReasoningEffortSchema, refineVariantExclusivity, VariantSchema } from './reasoning';
import { addDuplicateKeyIssues } from './duplicate-keys';
import { TaxonomyRouteKeySchema } from './taxonomy';
import { AutoRouterSchema, DEFAULT_AUTO_ROUTER, type AutoRouter } from './router';
import { OwnerIdentityShape } from './owner';
import { BENCHMARK_CONTAINER_BUDGET } from './benchmark-budget.mjs';
import {
  POLICY_SETTING_VALUE_DEFAULTS,
  POLICY_SETTING_VALUE_SCHEMAS,
  PolicySettingComputedMapSchema,
  PolicySettingOverridesSchema,
  PolicySettingsStateSchema,
} from './policy-settings';
import { isConcreteModelId } from './virtual-auto-model';
import {
  DEFAULT_BENCHMARK_ORG_ID,
  DEFAULT_BENCHMARK_USER_ID,
  INTERNAL_BOT_USER_ID_PATTERN,
  INTERNAL_BOT_USER_ID_PREFIX,
} from '../../uts-contracts/src/bot-identities';

export const BenchmarkKindSchema = z.enum(['classifier', 'decider']);
export type BenchmarkKind = z.infer<typeof BenchmarkKindSchema>;

/**
 * Which registry queue a run drains. Decider measurements all land in the one
 * global Benchmark-profile registry; the purpose only records who asked for the
 * entries — the saved platform decider list ('platform') or owner pools
 * ('user'). Each purpose owns its own decider slot, so the two queues run
 * independently; both draw on the shared container budget. Classifier runs
 * are always 'platform'.
 */
export const BENCHMARK_RUN_PURPOSES = ['platform', 'user'] as const;
export const BenchmarkRunPurposeSchema = z.enum(BENCHMARK_RUN_PURPOSES);
export type BenchmarkRunPurpose = (typeof BENCHMARK_RUN_PURPOSES)[number];

/** Queue selector for a manual decider run. 'both' starts one run per queue. */
export const BENCHMARK_QUEUE_SELECTORS = [...BENCHMARK_RUN_PURPOSES, 'both'] as const;
export const BenchmarkQueueSelectorSchema = z.enum(BENCHMARK_QUEUE_SELECTORS);
export type BenchmarkQueueSelector = (typeof BENCHMARK_QUEUE_SELECTORS)[number];

export { BENCHMARK_CONTAINER_BUDGET };

/** Scheduler limits an admin can override at runtime, without a deploy. */
export const BENCHMARK_SCHEDULER_SETTING_KEYS = ['slots', 'modelConcurrency'] as const;
export type BenchmarkSchedulerSettingKey = (typeof BENCHMARK_SCHEDULER_SETTING_KEYS)[number];

export const BenchmarkSchedulerLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(BENCHMARK_CONTAINER_BUDGET);

/**
 * Admin scheduler overrides. PUT replaces the whole set: a null or missing limit
 * falls back to the worker's `BENCHMARK_SCHEDULER_CONFIG`, then its default.
 */
export const BenchmarkSchedulerOverridesSchema = z.strictObject(
  Object.fromEntries(
    BENCHMARK_SCHEDULER_SETTING_KEYS.map(key => [
      key,
      BenchmarkSchedulerLimitSchema.nullable().default(null),
    ])
  ) as Record<
    BenchmarkSchedulerSettingKey,
    z.ZodDefault<z.ZodNullable<typeof BenchmarkSchedulerLimitSchema>>
  >
);
export type BenchmarkSchedulerOverrides = z.infer<typeof BenchmarkSchedulerOverridesSchema>;

export const BenchmarkSchedulerSettingSourceSchema = z.enum(['admin', 'env', 'default']);
export type BenchmarkSchedulerSettingSource = z.infer<typeof BenchmarkSchedulerSettingSourceSchema>;

/** `fallback` is the env or default value the setting returns to without an override. */
export const BenchmarkSchedulerSettingSchema = z.object({
  effective: BenchmarkSchedulerLimitSchema,
  source: BenchmarkSchedulerSettingSourceSchema,
  override: BenchmarkSchedulerLimitSchema.nullable(),
  fallback: BenchmarkSchedulerLimitSchema,
});
export type BenchmarkSchedulerSetting = z.infer<typeof BenchmarkSchedulerSettingSchema>;

/**
 * Unknown setting keys are stripped, so a client parses a worker that still serves
 * a retired setting.
 */
export const BenchmarkSchedulerConfigResponseSchema = z.object({
  settings: z.object({
    slots: BenchmarkSchedulerSettingSchema,
    modelConcurrency: BenchmarkSchedulerSettingSchema,
  } satisfies Record<BenchmarkSchedulerSettingKey, typeof BenchmarkSchedulerSettingSchema>),
  updatedAt: z.string().nullable(),
  updatedBy: z.string().nullable(),
});
export type BenchmarkSchedulerConfigResponse = z.infer<
  typeof BenchmarkSchedulerConfigResponseSchema
>;

/** Exact model/effort identity in persisted benchmark run snapshots. */
export const BenchmarkDeciderModelSchema = z
  .object({
    id: z.string().trim().min(1),
    // Canonical catalog variant key. Legacy run snapshots may omit it.
    variant: VariantSchema.optional(),
    // Legacy snapshot identity; new benchmark writers emit variant only.
    reasoningEffort: ReasoningEffortSchema.nullable().default(null),
  })
  .superRefine((model, ctx) => refineVariantExclusivity(model, ctx, 'Decider model'));
export type BenchmarkDeciderModel = z.infer<typeof BenchmarkDeciderModelSchema>;

/** Platform selectors choose models; the current catalog supplies every effort. */
export const BenchmarkPlatformModelSchema = z.object({
  id: z.string().trim().min(1),
});
export type BenchmarkPlatformModel = z.infer<typeof BenchmarkPlatformModelSchema>;

export const DEFAULT_BENCHMARK_DECIDER_MODEL_IDS: Record<AutoRouter, string> = {
  efficient: '~deepseek/deepseek-flash-latest',
  frontier: '~openai/gpt-sol-latest',
};

// Decider runs mint short-lived CLI tokens directly at UTS over the Worker's
// `uts:bot-token.mint` STS token, bound to the default benchmark identity.
export { DEFAULT_BENCHMARK_ORG_ID, DEFAULT_BENCHMARK_USER_ID, INTERNAL_BOT_USER_ID_PREFIX };

// Retired per-config concurrency knobs (maxConcurrency, userMaxConcurrency) are
// gone from the contract: container lanes come from the shared budget in
// BENCHMARK_CONTAINER_BUDGET. Zod strips the stale keys from payloads a
// previous admin UI or a stored config still sends.
const { minAccuracy, accuracyNoiseBand, productionTokenProfile, switchHorizonTurns } =
  POLICY_SETTING_VALUE_SCHEMAS;

export const BenchmarkConfigSchema = z
  .object({
    router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
    classifierModels: z.array(z.string().trim().min(1)).min(1),
    deciderModels: z.array(BenchmarkPlatformModelSchema).min(1).optional(),
    // The editable policy fields, derived from the shared declarations in
    // policy-settings.ts. The fixed policy settings have no config field left,
    // so a stored config or old admin payload carrying one parses with that key
    // stripped, like the retired concurrency knobs above.
    // Accuracy threshold for "gets the job done" (per taxonomy route).
    minAccuracy,
    accuracyNoiseBand: accuracyNoiseBand.default(POLICY_SETTING_VALUE_DEFAULTS.accuracyNoiseBand),
    // Saved identity override field. Absent or null means the worker uses
    // DEFAULT_BENCHMARK_USER_ID. The token mint refuses any identity other
    // than the fixed default pair, so non-default overrides are rejected.
    benchmarkUserId: z.string().trim().min(1).nullable().default(null),
    // Saved organization override field. Null means the worker uses
    // DEFAULT_BENCHMARK_ORG_ID; minting accepts only that default org.
    benchmarkOrgId: z.string().trim().min(1).nullable().default(null),
    productionTokenProfile: productionTokenProfile
      .nullable()
      .default(POLICY_SETTING_VALUE_DEFAULTS.productionTokenProfile),
    switchHorizonTurns: switchHorizonTurns
      .nullable()
      .default(POLICY_SETTING_VALUE_DEFAULTS.switchHorizonTurns),
    // Admin overrides for system-optimal policy settings. Null/absent entries
    // mean "use the computed value". Server-owned: the computed map is never
    // written through this schema.
    policyOverrides: PolicySettingOverridesSchema.nullable().optional(),
    policyComputed: PolicySettingComputedMapSchema.nullable().optional(),
    updatedAt: z.string().nullable(),
    updatedBy: z.string().nullable(),
  })
  .transform(config => ({
    ...config,
    deciderModels: config.deciderModels ?? [
      { id: DEFAULT_BENCHMARK_DECIDER_MODEL_IDS[config.router] },
    ],
  }))
  // Flags each list entry whose (trimmed) id already appeared earlier in the
  // array. Model ids are the D1 primary keys for config_classifier_models /
  // config_decider_models, so duplicates would otherwise reach the DB as an
  // opaque constraint violation (HTTP 500) instead of an actionable 400.
  .superRefine((config, ctx) => {
    addDuplicateKeyIssues(config.classifierModels, ctx, id => id, {
      pathPrefix: ['classifierModels'],
      message: id => `Duplicate model id: ${id}`,
    });
    addDuplicateKeyIssues(config.deciderModels, ctx, model => model.id, {
      pathPrefix: ['deciderModels'],
      message: id => `Duplicate model id: ${id}`,
    });
  });
export type BenchmarkConfig = z.infer<typeof BenchmarkConfigSchema>;

/**
 * Fixed policy fields the previous web release still requires in the admin
 * config response. Production deploys this worker before the web promotion
 * (ADR 0003 invariant 7), so the response keeps them, projected from the
 * resolved policy, until that release is promoted. Remove this schema with the
 * projection in the worker's admin routes.
 */
export const BenchmarkConfigAdminLegacyFieldsSchema = z.object({
  frontierMinAccuracyDelta: POLICY_SETTING_VALUE_SCHEMAS.frontierMinAccuracyDelta,
  switchCostFactor: POLICY_SETTING_VALUE_SCHEMAS.switchCostFactor,
  bestAccuracySwitchThreshold: POLICY_SETTING_VALUE_SCHEMAS.bestAccuracySwitchThreshold,
  lowConfidenceThreshold: POLICY_SETTING_VALUE_SCHEMAS.lowConfidenceThreshold.nullable(),
  classifierRepetitions: POLICY_SETTING_VALUE_SCHEMAS.classifierRepetitions,
  deciderRepetitions: POLICY_SETTING_VALUE_SCHEMAS.deciderRepetitions,
  classifierMaxP95LatencyMs: POLICY_SETTING_VALUE_SCHEMAS.classifierMaxP95LatencyMs.nullable(),
});
export type BenchmarkConfigAdminLegacyFields = z.infer<
  typeof BenchmarkConfigAdminLegacyFieldsSchema
>;

/** Admin config response body: the editable config plus the transitional fields. */
export type BenchmarkConfigAdminResponseConfig = BenchmarkConfig & BenchmarkConfigAdminLegacyFields;

export type BenchmarkIdentity = { benchmarkUserId: string; benchmarkOrgId: string };
export type BenchmarkIdentityOverrides = Pick<
  BenchmarkConfig,
  'benchmarkUserId' | 'benchmarkOrgId'
>;

/** A saved identity override the bot-token mint would refuse. */
export class BenchmarkIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkIdentityError';
  }
}

export function resolveBenchmarkIdentity(config: BenchmarkIdentityOverrides): BenchmarkIdentity {
  const benchmarkUserId = config.benchmarkUserId ?? DEFAULT_BENCHMARK_USER_ID;
  if (!INTERNAL_BOT_USER_ID_PATTERN.test(benchmarkUserId)) {
    throw new BenchmarkIdentityError(
      `benchmarkUserId override "${benchmarkUserId}" is not an internal bot user; ` +
        `use a ${INTERNAL_BOT_USER_ID_PREFIX}* user or clear the override`
    );
  }
  return {
    benchmarkUserId,
    benchmarkOrgId: config.benchmarkOrgId ?? DEFAULT_BENCHMARK_ORG_ID,
  };
}

export const BenchmarkRunStatusSchema = z.enum(['running', 'completed', 'failed']);
export type BenchmarkRunStatus = z.infer<typeof BenchmarkRunStatusSchema>;

export const BenchmarkModelSummarySchema = z.object({
  model: z.string(),
  // Exact-pair identity for summary rows. Optional so already-persisted run
  // payloads and old admin-UI responses still parse. Null = default/no variant.
  variant: VariantSchema.optional(),
  // '*' for classifier runs, otherwise "<taskType>/<subtaskType>".
  routeKey: z.union([TaxonomyRouteKeySchema, z.literal('*')]),
  accuracy: z.number(),
  avgCostUsd: z.number().nullable(),
  avgLatencyMs: z.number(),
  p50LatencyMs: z.number().nullable(),
  p50TtftMs: z.number().nonnegative().nullable().optional(),
  p95LatencyMs: z.number().nullable(),
  cases: z.number().int(),
  // Cases that reported a cost: the denominator of `avgCostUsd` for the route.
  // Absent or null on a summary from a worker that predates it and on rows
  // written before it was stored, so a reader must treat it as unknown rather
  // than assume every case was priced.
  costedCases: z.number().int().nonnegative().nullable().optional(),
  errors: z.number().int(),
  timeouts: z.number().int().default(0),
  // Classifier runs only: share of cases whose predicted taskType/subtaskType
  // equals the golden route key, the only axes the decision engine reads.
  // Null for decider runs and for classifier runs recorded before it existed.
  routeAccuracy: z.number().min(0).max(1).nullable().default(null),
  // Mean tokens per graded case with disjoint input counts: avgInputTokens excludes cache reads
  // (and includes cache writes), avgCachedInputTokens is the cached-read subset, and output
  // excludes reasoning. Null for summaries recorded before token capture.
  avgInputTokens: z.number().nonnegative().nullable().default(null),
  avgCachedInputTokens: z.number().nonnegative().nullable().default(null),
  avgOutputTokens: z.number().nonnegative().nullable().default(null),
  avgReasoningTokens: z.number().nonnegative().nullable().default(null),
});
export type BenchmarkModelSummary = z.infer<typeof BenchmarkModelSummarySchema>;

// Live case tally for a running run. `totalCases` is null when the expected
// total cannot be derived exactly (the dataset changed after the run started),
// so a reader shows counts without a completion estimate.
export const BenchmarkRunProgressSchema = z.object({
  completedCases: z.number().int().nonnegative(),
  totalCases: z.number().int().nonnegative().nullable(),
  failedCases: z.number().int().nonnegative(),
});
export type BenchmarkRunProgress = z.infer<typeof BenchmarkRunProgressSchema>;

/**
 * Cost and case tallies over one run's graded cases. `totalCostUsd` is the sum of
 * the cases whose provider reported a cost, and null when none did — a run can
 * measure cases without anyone knowing what they cost.
 */
export const BenchmarkRunTotalsSchema = z.object({
  totalCostUsd: z.number().nullable(),
  measuredCases: z.number().int().nonnegative(),
  erroredCases: z.number().int().nonnegative(),
});
export type BenchmarkRunTotals = z.infer<typeof BenchmarkRunTotalsSchema>;

export const BenchmarkRunSchema = z.object({
  id: z.string(),
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  kind: BenchmarkKindSchema,
  // Defaulted so run payloads persisted before the field existed still parse.
  purpose: BenchmarkRunPurposeSchema.default('platform'),
  status: BenchmarkRunStatusSchema,
  startedAt: z.string(),
  completedAt: z.string().nullable(),
  error: z.string().nullable(),
  // Optional so run payloads persisted before the field existed still parse.
  // Omitted for terminal runs, whose counts are already final in their summaries.
  progress: BenchmarkRunProgressSchema.optional(),
  // Admin run list only, and optional for the same reason: the list computes
  // them from case_results, a stored run row has none.
  totals: BenchmarkRunTotalsSchema.optional(),
  // Model ids the run enqueued, so the admin can find a model's run by name
  // without loading any run's summaries. Optional: only the list serves it.
  models: z.array(z.string()).optional(),
});
export type BenchmarkRun = z.infer<typeof BenchmarkRunSchema>;

/**
 * Field the previous web release still requires on each run of the admin run
 * list. Production deploys this worker before the web promotion (ADR 0003
 * invariant 7), so the list keeps an empty `summaries` array per run until that
 * release is promoted; the per-run summaries route serves the rows. Remove this
 * schema with the projection in the worker's admin routes.
 */
export const BenchmarkRunAdminLegacyFieldsSchema = z.object({ summaries: z.tuple([]) });
export type BenchmarkRunAdminLegacyFields = z.infer<typeof BenchmarkRunAdminLegacyFieldsSchema>;

/** Admin run list entry: the run plus the transitional fields. */
export type BenchmarkRunAdminResponseRun = BenchmarkRun & BenchmarkRunAdminLegacyFields;

export const BenchmarkRunsResponseSchema = z.object({
  runs: z.array(BenchmarkRunSchema),
  // Ids of every running run of the requested router, whatever the list filter,
  // so one request per poll both lists runs and tells which runs are still
  // going. Absent from workers that predate it; readers then fall back to the
  // listed runs.
  runningRunIds: z.array(z.string()).optional(),
});
export type BenchmarkRunsResponse = z.infer<typeof BenchmarkRunsResponseSchema>;
/**
 * One measured (model, variant) pair summed over every route of a run: the
 * answer to "what did this model score and cost" without reading the routes.
 * `accuracy` is the mean case score; `costPerCaseUsd` is the mean over the cases
 * that reported a cost, so both cost fields are null when none did.
 */
export const BenchmarkModelTotalsSchema = z.object({
  model: z.string(),
  variant: VariantSchema.optional(),
  accuracy: z.number(),
  // Classifier runs only, as on BenchmarkModelSummarySchema.
  routeAccuracy: z.number().min(0).max(1).nullable(),
  costPerCaseUsd: z.number().nullable(),
  totalCostUsd: z.number().nullable(),
  cases: z.number().int().nonnegative(),
  // Cases that reported no cost. They are outside the mean and the total, which
  // only cover the cases that did, and the console states them apart.
  uncostedCases: z.number().int().nonnegative().default(0),
  errors: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
});
export type BenchmarkModelTotals = z.infer<typeof BenchmarkModelTotalsSchema>;

/** Input tallies for one (model, variant) pair, before rounding and cost null rules. */
export type BenchmarkModelTotalsInput = {
  model: string;
  variant?: string | null | undefined;
  scoreSum: number;
  cases: number;
  routeHits?: number | null;
  routeGraded?: number | null;
  costSum: number | null;
  costedCases: number;
  errors: number;
  timeouts: number;
};

/** Most accurate first, then cheaper per case (unknown cost last), then pair name. */
export function compareBenchmarkModelTotals(
  a: BenchmarkModelTotals,
  b: BenchmarkModelTotals
): number {
  if (b.accuracy !== a.accuracy) return b.accuracy - a.accuracy;
  const costA = a.costPerCaseUsd ?? Number.POSITIVE_INFINITY;
  const costB = b.costPerCaseUsd ?? Number.POSITIVE_INFINITY;
  if (costA !== costB) return costA - costB;
  return `${a.model} ${a.variant ?? ''}`.localeCompare(`${b.model} ${b.variant ?? ''}`);
}

/** Build one pair's rounded totals, keeping an unknown cost null rather than zero. */
export function buildBenchmarkModelTotals(input: BenchmarkModelTotalsInput): BenchmarkModelTotals {
  const costTotal = input.costSum !== null && input.costedCases > 0 ? input.costSum : null;
  return {
    model: input.model,
    variant: input.variant,
    accuracy: input.cases > 0 ? Number((input.scoreSum / input.cases).toFixed(4)) : 0,
    routeAccuracy:
      input.routeGraded != null && input.routeGraded > 0
        ? Number(((input.routeHits ?? 0) / input.routeGraded).toFixed(4))
        : null,
    costPerCaseUsd: costTotal !== null ? Number((costTotal / input.costedCases).toFixed(8)) : null,
    totalCostUsd: costTotal !== null ? Number(costTotal.toFixed(8)) : null,
    cases: input.cases,
    uncostedCases: input.costSum === null ? input.cases : input.cases - input.costedCases,
    errors: input.errors,
    timeouts: input.timeouts,
  };
}

/** Fold route summaries into one rounded total per measured (model, variant) pair. */
export function modelTotalsFromSummaries(
  summaries: readonly BenchmarkModelSummary[]
): BenchmarkModelTotals[] {
  const groups = new Map<
    string,
    {
      model: string;
      variant: BenchmarkModelSummary['variant'];
      scoreSum: number;
      costSum: number;
      costedCases: number;
      costedKnown: boolean;
      cases: number;
      errors: number;
      timeouts: number;
    }
  >();
  for (const summary of summaries) {
    const key = JSON.stringify([summary.model, summary.variant ?? null]);
    const group = groups.get(key);
    // `avgCostUsd` is the route's mean over the cases that reported a cost, so
    // the route's total is that mean times its costed count — never times
    // `cases`, which also counts the errored and timed-out rows it left out.
    // A route whose own count is unknown (a row written before the count was
    // captured) has no denominator, so the pair's cost stays unknown rather
    // than being charged at the route's mean. A route that reported no cost at
    // all has a known count of zero: it contributes nothing and its cases are
    // counted as uncosted.
    const routeCosted = summary.costedCases ?? null;
    // A count of zero is known (nothing was priced); a positive count needs the
    // mean it belongs to. Anything else is a row older than the count.
    const costKnown = routeCosted === 0 || (routeCosted !== null && summary.avgCostUsd !== null);
    const costed = costKnown ? (summary.avgCostUsd ?? 0) * (routeCosted ?? 0) : 0;
    if (group) {
      group.scoreSum += summary.accuracy * summary.cases;
      group.costSum += costed;
      group.costedCases += costKnown ? (routeCosted ?? 0) : 0;
      group.costedKnown = group.costedKnown && costKnown;
      group.cases += summary.cases;
      group.errors += summary.errors;
      group.timeouts += summary.timeouts;
    } else {
      groups.set(key, {
        model: summary.model,
        variant: summary.variant,
        scoreSum: summary.accuracy * summary.cases,
        costSum: costed,
        costedCases: costKnown ? (routeCosted ?? 0) : 0,
        costedKnown: costKnown,
        cases: summary.cases,
        errors: summary.errors,
        timeouts: summary.timeouts,
      });
    }
  }
  return [...groups.values()]
    .map(group =>
      buildBenchmarkModelTotals({
        model: group.model,
        variant: group.variant,
        scoreSum: group.scoreSum,
        cases: group.cases,
        costSum: group.costedKnown ? group.costSum : null,
        costedCases: group.costedCases,
        errors: group.errors,
        timeouts: group.timeouts,
      })
    )
    .toSorted(compareBenchmarkModelTotals);
}

export const BenchmarkRunSummariesResponseSchema = z.object({
  summaries: z.array(BenchmarkModelSummarySchema),
  // Optional: absent from workers that predate it, and the route rows still
  // serve the run's detail.
  modelTotals: z.array(BenchmarkModelTotalsSchema).optional(),
});
export type BenchmarkRunSummariesResponse = z.infer<typeof BenchmarkRunSummariesResponseSchema>;
// A config save persists the config first, then syncs the platform registry and
// republishes the routing table. Either step can fail after the save; the save
// still succeeds and reports what did not happen.
export const BenchmarkConfigSaveWarningSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('registry_sync_failed'), message: z.string() }),
  z.object({ kind: z.literal('routing_table_publish_failed'), message: z.string() }),
]);
export type BenchmarkConfigSaveWarning = z.infer<typeof BenchmarkConfigSaveWarningSchema>;
// Outcome of the platform-queue drain a save runs after its registry sync and
// publish. A separate field rather than a `warnings` kind: `warnings` is a
// discriminated union, so an older web release would reject a kind it does not
// know and show the whole save as failed. An unknown top-level key is stripped
// by that release instead, so this only ever adds information.
export const BenchmarkConfigSaveDrainSchema = z.object({
  // The run the save started, or null when nothing was pending (every pair
  // already measured or in flight) or the queue's run slot was occupied.
  runId: z.string().nullable(),
  entryCount: z.number().int(),
  // Set when the drain did not start a run in this request: `active_run` when
  // the queue already had one, `nothing_pending` when the queue had nothing to
  // claim (an owner run in flight, or every pair already measured), `timeout`
  // when the bounded drain exceeded its deadline, `failed` when it threw. The
  // per-minute scheduler picks the work up either way.
  //
  // This field is new in the release that added drain-on-save, so no released
  // web parses it. When adding a member, remember a released web parses this
  // object with its own enum: an unknown value fails its whole save, so a new
  // member has to reach the web before the worker emits it.
  skipped: z.enum(['active_run', 'nothing_pending', 'timeout', 'failed']).nullable(),
});
export type BenchmarkConfigSaveDrain = z.infer<typeof BenchmarkConfigSaveDrainSchema>;

// config is null until an admin saves one — the worker never fabricates a
// default config, and runs cannot start without a saved one.
export const BenchmarkConfigResponseSchema = z.object({
  config: BenchmarkConfigSchema.nullable(),
  // Per-setting effective/computed/override resolution. Null when no config is
  // saved; optional so PUT responses from an older worker still parse.
  policySettings: PolicySettingsStateSchema.nullable().optional(),
  // PUT only. Optional so GET responses and older workers still parse.
  warnings: z.array(BenchmarkConfigSaveWarningSchema).optional(),
  // PUT only. Optional so a GET, or a response from a worker that predates the
  // drain-on-save, still parses.
  drain: BenchmarkConfigSaveDrainSchema.optional(),
});
export const StartBenchmarkRunRequestSchema = z.object({
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  kind: BenchmarkKindSchema,
  // Re-run every configured model even when prior results exist. Classifier
  // only — decider dedup is the registry's job.
  force: z.boolean().default(false),
  // Which registry queue a decider run drains. Ignored for classifier runs.
  queue: BenchmarkQueueSelectorSchema.default('platform'),
});

export type BenchmarkRunRouterResolution =
  | { success: true; router: AutoRouter }
  | { success: false; error: 'Invalid router' | 'Conflicting router' };

/**
 * Single source of truth for the router a benchmark run executes on. The admin
 * route, the web client, and the worker all resolve through this helper so audit
 * metadata, outbound request parameters, and execution cannot disagree. Any
 * explicitly supplied query or body router must be valid; classifier runs always
 * execute on the default router, while decider runs reject conflicting explicit
 * query and body routers.
 */
export function resolveBenchmarkRunRouter({
  kind,
  queryRouter,
  bodyRouter,
}: {
  kind: BenchmarkKind;
  queryRouter?: unknown;
  bodyRouter?: unknown;
}): BenchmarkRunRouterResolution {
  const parsedQuery = queryRouter == null ? undefined : AutoRouterSchema.safeParse(queryRouter);
  if (parsedQuery && !parsedQuery.success) return { success: false, error: 'Invalid router' };
  const parsedBody = bodyRouter == null ? undefined : AutoRouterSchema.safeParse(bodyRouter);
  if (parsedBody && !parsedBody.success) return { success: false, error: 'Invalid router' };
  if (kind === 'classifier') return { success: true, router: DEFAULT_AUTO_ROUTER };
  const resolvedQuery = parsedQuery?.data;
  const resolvedBody = parsedBody?.data;
  if (resolvedQuery && resolvedBody && resolvedQuery !== resolvedBody) {
    return { success: false, error: 'Conflicting router' };
  }
  return { success: true, router: resolvedQuery ?? resolvedBody ?? DEFAULT_AUTO_ROUTER };
}
export const StartedBenchmarkRunSchema = z.object({
  runId: z.string(),
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  purpose: BenchmarkRunPurposeSchema,
  entryCount: z.number().int(),
});
export type StartedBenchmarkRun = z.infer<typeof StartedBenchmarkRunSchema>;
export const StartBenchmarkRunResponseSchema = z.object({
  // Null when a queue drain found no pending work — nothing was started.
  runId: z.string().nullable(),
  enqueuedModels: z.number().int(),
  skippedModels: z.array(z.string()).default([]),
  // One entry per run actually started. 'both' can start two.
  startedRuns: z.array(StartedBenchmarkRunSchema).default([]),
  // One entry per queue that could not start. Reported even when another queue
  // did start, or a wedged queue would read as "nothing pending".
  drainErrors: z.array(z.string()).default([]),
});

/**
 * Wire status for a Benchmark profile. Presentation maps pending/running to
 * "Benchmarking"; "Unavailable" is a web-derived state and never a wire status.
 * A permanently failed profile is reported as `failed` with a `permanent` failure.
 */
export const BenchmarkProfileStatusSchema = z.enum(['pending', 'running', 'ready', 'failed']);
export type BenchmarkProfileStatus = z.infer<typeof BenchmarkProfileStatusSchema>;

/** Bounded failure text stored on failed profile rows. */
export const BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH = 500;

export const BenchmarkProfileFailureClassSchema = z.enum([
  'catalog_absent',
  'context_too_small',
  'model_not_found',
  'unsupported',
  'provider_unavailable',
  'model_resolution',
  'ambiguous_execution',
  'container_capacity',
  'catalog_load',
  'grader',
  'run_timed_out',
  'orphaned_claim',
  'run_init_failed',
  'unknown',
]);
export type BenchmarkProfileFailureClass = z.infer<typeof BenchmarkProfileFailureClassSchema>;

const BenchmarkProfileFailureShape = {
  failureClass: BenchmarkProfileFailureClassSchema,
  reason: z.string().max(BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH).nullable(),
  /** Consecutive failed runs since the last ready measurement. */
  attempts: z.number().int().nonnegative(),
  firstFailedAt: z.string(),
  lastFailedAt: z.string(),
};

export const BenchmarkProfileFailureSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('retryable'),
    ...BenchmarkProfileFailureShape,
    /** Earliest time a bulk requeue re-admits this profile. */
    retryAfter: z.string(),
  }),
  z.object({
    kind: z.literal('permanent'),
    ...BenchmarkProfileFailureShape,
    cause: z.enum(['terminal_class', 'model_budget_exhausted', 'infrastructure_budget_exhausted']),
  }),
]);
export type BenchmarkProfileFailure = z.infer<typeof BenchmarkProfileFailureSchema>;

export const BenchmarkRegistryFailedEntrySchema = z.object({
  model: z.string().trim().min(1),
  variant: VariantSchema,
  queues: z.array(BenchmarkRunPurposeSchema).min(1),
  runId: z.string().nullable(),
  failure: BenchmarkProfileFailureSchema,
});
export type BenchmarkRegistryFailedEntry = z.infer<typeof BenchmarkRegistryFailedEntrySchema>;

/** Registry row counts for one queue, under the live engine identity. */
export const BenchmarkRegistryQueueSchema = z.object({
  pending: z.number().int(),
  running: z.number().int(),
  ready: z.number().int(),
  failed: z.number().int(),
});
export type BenchmarkRegistryQueue = z.infer<typeof BenchmarkRegistryQueueSchema>;

// One row-count schema per queue purpose: a new purpose is a compile error here, and the
// response below spreads this shape so it cannot be served without it.
const BenchmarkRegistryQueueCountsShape = {
  platform: BenchmarkRegistryQueueSchema,
  user: BenchmarkRegistryQueueSchema,
} satisfies Record<BenchmarkRunPurpose, typeof BenchmarkRegistryQueueSchema>;

/**
 * Snapshot of the global decider registry. A pair wanted by both the platform
 * list and an owner pool is counted in both queues — it is one row, measured
 * once, and shared.
 */
export const BenchmarkRegistryResponseSchema = z.object({
  engineIdentity: z.string(),
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  repetitions: z.number().int(),
  ...BenchmarkRegistryQueueCountsShape,
  platformEntries: z
    .array(
      z.object({
        model: z.string().trim().min(1),
        variant: VariantSchema,
        status: BenchmarkProfileStatusSchema,
      })
    )
    .optional(),
  /** Failed rows of the live identity that a queue still wants, retryable and permanent. */
  failedEntries: z.array(BenchmarkRegistryFailedEntrySchema).optional(),
  /**
   * Retryable failed platform pairs a bulk requeue can move now, with no live chunk.
   * Optional so a response from a worker that predates it still parses.
   */
  requeueablePlatformFailed: z.number().int().min(0).optional(),
});
export type BenchmarkRegistryResponse = z.infer<typeof BenchmarkRegistryResponseSchema>;

export const RequeueBenchmarkRegistryRequestSchema = z.object({
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  scope: BenchmarkQueueSelectorSchema,
  /**
   * Requeue every retryable failed row now, including one still inside its
   * `2^(attempts-1)` hour retry window. Permanent failures stay excluded.
   */
  ignoreBackoff: z.boolean().default(false),
});
export const RequeueBenchmarkRegistryResponseSchema = z.object({
  requeued: z.number().int(),
});

/** Admin re-admit of one failed registry pair; clears its failure history. */
export const ReadmitBenchmarkProfileRequestSchema = z.object({
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  entry: BenchmarkPairSchema,
});

export const RefreshBenchmarkProfilesRequestSchema = z.object({
  router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
  mode: z.enum(['refresh', 'repair_unavailable', 'readmit']),
  /**
   * Set by the console's readmit fallback: a generic refresh must run the
   * failed/unavailable-only transition, so a fallback that straddles a deploy
   * boundary and lands on a newer Worker never refreshes a live row.
   */
  failedOnly: z.boolean().optional(),
  entries: z
    .array(
      BenchmarkPairSchema.refine(entry => isConcreteModelId(entry.model), {
        message: 'Refresh requires concrete model IDs.',
      })
    )
    .min(1)
    .max(100)
    .superRefine((entries, ctx) => {
      addDuplicateKeyIssues(entries, ctx, benchmarkPairKey, {
        message: () => 'Duplicate benchmark pair.',
      });
    }),
});
export type RefreshBenchmarkProfilesRequest = z.infer<typeof RefreshBenchmarkProfilesRequestSchema>;

export const RefreshBenchmarkProfilesResponseSchema = z.object({
  refreshed: z.array(BenchmarkPairSchema),
  unavailable: z.array(BenchmarkPairSchema),
  skipped: z.array(BenchmarkPairSchema),
  /**
   * Why each `unavailable` pair was refused, by the same rule the drain applies. Optional
   * so a response from a worker that predates it still parses.
   */
  refusals: z
    .array(
      z.object({
        entry: BenchmarkPairSchema,
        failureClass: BenchmarkProfileFailureClassSchema,
        reason: z.string(),
      })
    )
    .optional(),
});
export type RefreshBenchmarkProfilesResponse = z.infer<
  typeof RefreshBenchmarkProfilesResponseSchema
>;

/** Worker admin paths governed by the routing-tables STS read family. */
export const BENCHMARK_ROUTING_TABLE_PATH = '/admin/routing-table';
export const BENCHMARK_CLASSIFIER_WINNER_PATH = '/admin/classifier-winner';

/** Benchmark admin paths shared by the web client, the worker manifest, and route registration. */
export const BENCHMARK_ADMIN_CONFIG_PATH = '/admin/config';
export const BENCHMARK_ADMIN_SCHEDULER_CONFIG_PATH = '/admin/scheduler-config';
export const BENCHMARK_ADMIN_RUNS_PATH = '/admin/runs';
export const BENCHMARK_ADMIN_REGISTRY_PATH = '/admin/registry';
export const BENCHMARK_ADMIN_REGISTRY_REQUEUE_PATH = '/admin/registry/requeue';
export const BENCHMARK_ADMIN_REGISTRY_REQUEUE_IMMEDIATE_PATH = '/admin/registry/requeue-immediate';
export const BENCHMARK_ADMIN_REGISTRY_REFRESH_PATH = '/admin/registry/refresh';
export const BENCHMARK_ADMIN_REGISTRY_READMIT_PATH = '/admin/registry/readmit';
export const BENCHMARK_ADMIN_REGISTRY_REMEASURE_PROMPT_TRANSPORT_PATH =
  '/admin/registry/remeasure-prompt-transport';
export const BENCHMARK_ADMIN_PROFILES_REGISTER_PATH = '/admin/profiles/register';
export const BENCHMARK_ADMIN_PROFILES_SUBSCRIPTIONS_PATH = '/admin/profiles/subscriptions';
export const BENCHMARK_ADMIN_DEBUG_CLI_PATH = '/admin/debug-cli';

/** Parameterized run paths; Hono registers the pattern, the client expands it. */
export const BENCHMARK_ADMIN_RUN_SUMMARIES_PATH_PATTERN = '/admin/runs/:runId/summaries';
export const BENCHMARK_ADMIN_RUN_CANCEL_PATH_PATTERN = '/admin/runs/:runId/cancel';

function expandBenchmarkRunPath(pattern: string, runId: string): string {
  return pattern.replace(':runId', encodeURIComponent(runId));
}

export function benchmarkAdminRunSummariesPath(runId: string): string {
  return expandBenchmarkRunPath(BENCHMARK_ADMIN_RUN_SUMMARIES_PATH_PATTERN, runId);
}

export function benchmarkAdminRunCancelPath(runId: string): string {
  return expandBenchmarkRunPath(BENCHMARK_ADMIN_RUN_CANCEL_PATH_PATTERN, runId);
}

export const BenchmarkRoutingTableResponseSchema = z.object({
  table: ConsumerRoutingTableSchema.nullable(),
  publishedAt: z.string().nullable(),
});
export type BenchmarkRoutingTableResponse = z.infer<typeof BenchmarkRoutingTableResponseSchema>;

// The cheapest classifier candidate meeting the accuracy threshold, derived
// on read from the latest completed classifier run (served via
// /admin/classifier-winner and cached in the auto-routing KV namespace).
export const ClassifierWinnerSchema = z.object({
  // Marks a winner measured by the System One classifier. A winner from a
  // benchmark worker that predates the cutover lacks it and fails to parse, so
  // the auto-routing worker falls back to DEFAULT_CLASSIFIER_MODEL whatever the
  // deploy order.
  engine: z.literal('system-one'),
  model: z.string().trim().min(1),
  runId: z.string(),
  accuracy: z.number(),
  p95LatencyMs: z.number().nullable().default(null),
  generatedAt: z.string(),
});
export type ClassifierWinner = z.infer<typeof ClassifierWinnerSchema>;

// Renamed at the System One cutover so a cached chat-model winner is never read.
export const CLASSIFIER_WINNER_KV_KEY = 'classifier_system_one_winner';

export const ClassifierWinnerResponseSchema = z.object({
  winner: ClassifierWinnerSchema.nullable(),
});
export type ClassifierWinnerResponse = z.infer<typeof ClassifierWinnerResponseSchema>;

// Benchmark profile registry (global per exact measurement pair + engine).

/**
 * One row per requested profile. `failure` is the structured failure and wins when
 * present; `failureReason` is the bounded flat text and is the fallback, null even on a
 * failed row when the stored row has no reason. A reader shows `failure.reason` first,
 * then `failureReason`. A pending or ready row carries neither. Both stay valid on the
 * wire because the registry reports a profile that was never admitted (and a
 * subscription resolution error) as `failed` with the flat text only.
 */
export const BenchmarkProfileEntryStatusSchema = z.object({
  entry: BenchmarkPairSchema,
  status: BenchmarkProfileStatusSchema,
  failureReason: z.string().max(BENCHMARK_PROFILE_FAILURE_REASON_MAX_LENGTH).nullable().optional(),
  failure: BenchmarkProfileFailureSchema.nullable().optional(),
});
export type BenchmarkProfileEntryStatus = z.infer<typeof BenchmarkProfileEntryStatusSchema>;

export const RegisterBenchmarkProfilesRequestSchema = z
  .object({
    router: AutoRouterSchema.default(DEFAULT_AUTO_ROUTER),
    ...OwnerIdentityShape,
    entries: EfficientModelPoolSchema,
    // Subset of `entries` the owner explicitly retries after a terminal failure.
    // Absent/empty means no explicit retries (failed current profiles are reported
    // without re-admission).
    retryEntries: z.array(PoolEntrySchema).optional(),
  })
  .superRefine((request, ctx) => {
    if (!request.retryEntries || request.retryEntries.length === 0) return;
    const entryKeys = new Set(request.entries.map(poolEntryKey));
    request.retryEntries.forEach((entry, index) => {
      const key = poolEntryKey(entry);
      if (!entryKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['retryEntries', index],
          message: `retryEntry must appear in entries: ${key}`,
        });
      }
    });
  });
export type RegisterBenchmarkProfilesRequest = z.input<
  typeof RegisterBenchmarkProfilesRequestSchema
>;

export const SyncBenchmarkSubscriptionsRequestSchema = z.object({
  ...OwnerIdentityShape,
  entries: EfficientModelPoolSchema.nullable(),
  restorePrevious: z.boolean().optional(),
});
export type SyncBenchmarkSubscriptionsRequest = z.infer<
  typeof SyncBenchmarkSubscriptionsRequestSchema
>;

export const BenchmarkProfileStatusesResponseSchema = z.object({
  statuses: z.array(BenchmarkProfileEntryStatusSchema),
});
export type BenchmarkProfileStatusesResponse = z.infer<
  typeof BenchmarkProfileStatusesResponseSchema
>;

/** 429 body when an owner exceeds the rolling 24h profile admission limit. */
export const BenchmarkProfileQuotaErrorSchema = z.object({
  error: z.string(),
  // ISO timestamp when the owner may request new benchmarks again.
  retryAt: z.string(),
});
export type BenchmarkProfileQuotaError = z.infer<typeof BenchmarkProfileQuotaErrorSchema>;

export const CustomRoutingTableResponseSchema = z.object({
  table: ConsumerCustomRoutingTableSchema.nullable(),
  // Entry key -> concrete gateway target this pool entry dispatches because its saved pin names a
  // catalog-present target, even before a measurement exists. A pinned entry whose target is gone is
  // absent: its live alias target serves instead. Optional so a not-yet-redeployed worker still parses.
  servingPins: z.record(z.string(), z.string()).optional(),
  // Entry keys whose saved pin names a concrete target the worker's catalog no longer has, so the
  // pool serves the live alias target with a warning. Never set for a retired target the saved pin
  // no longer names, and never for a pin whose target still exists. Optional during deploy overlap.
  servingFallback: z.array(z.string().min(1)).optional(),
});
export type CustomRoutingTableResponse = z.infer<typeof CustomRoutingTableResponseSchema>;
