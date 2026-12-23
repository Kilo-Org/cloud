import * as z from 'zod';
import { POLICY_SETTING_VALUE_SCHEMAS } from './policy-settings';
import { MAX_ROUTING_RECORD_CANDIDATES } from './routing-record';
import { BenchmarkPairSchema } from './routing-table';

// One schema per field for the private context and the public view, so every count or time the
// context accepts also passes the public parse.
const BenchmarkRunsSchema = z
  .number()
  .int()
  .nonnegative()
  .nullable()
  .describe(
    'Graded benchmark runs behind this pair on the draft route, counting every repetition and ' +
      'errored run; not a count of distinct cases. For Efficient and Frontier the task fit is a ' +
      "pooled estimate, so the route's own count understates the evidence behind it. Null means " +
      'unavailable, including a pair measured more than once on the route and a table without ' +
      'per-pair counts.'
  );
const TableGeneratedAtSchema = z
  .string()
  .min(1)
  .nullable()
  .describe(
    'Time the published routing table was built, as the table records it. It is not when any ' +
      'candidate was measured: routes held from older tables keep older measurements. Null when ' +
      'the routing worker did not send it.'
  );

const PreviewBenchmarkMeasurementSchema = BenchmarkPairSchema.extend({
  accuracy: z.number().min(0).max(1).nullable(),
  avgCostUsd: z.number().nonnegative().nullable(),
  benchmarkRuns: BenchmarkRunsSchema.default(null),
}).describe(
  'Published numbers for one pair on the draft route of the table the preview decided from. ' +
    'All are null when the route has no single measurement for the pair.'
);

/** The private numbers a preview worker decided from. Never returned to gateway callers. */
export const AutoRoutingPreviewComparisonContextSchema = z.object({
  tableVersion: z.string().min(1),
  tableGeneratedAt: TableGeneratedAtSchema.default(null),
  minAccuracy: POLICY_SETTING_VALUE_SCHEMAS.minAccuracy,
  eligibleCandidates: z.array(PreviewBenchmarkMeasurementSchema).max(MAX_ROUTING_RECORD_CANDIDATES),
  currentModel: PreviewBenchmarkMeasurementSchema.nullable(),
});
export type AutoRoutingPreviewComparisonContext = z.infer<
  typeof AutoRoutingPreviewComparisonContextSchema
>;

/**
 * Reads a worker's comparison context. A worker that predates benchmark numbers, or sends numbers
 * that fail validation, reads with `minAccuracy: null` so the gateway reports it unavailable.
 */
export const AutoRoutingPreviewComparisonContextReadSchema = z.union([
  AutoRoutingPreviewComparisonContextSchema,
  z
    .object({
      tableVersion: z.string().min(1),
      eligibleCandidates: z.array(BenchmarkPairSchema).max(MAX_ROUTING_RECORD_CANDIDATES),
    })
    .transform(({ tableVersion }) => ({
      tableVersion,
      tableGeneratedAt: null,
      minAccuracy: null,
      eligibleCandidates: [],
      currentModel: null,
    })),
]);

export const AutoRoutingPreviewComparisonUnavailableReasonSchema = z
  .enum(['no_comparison_context', 'no_benchmark_numbers', 'policy_check_failed'])
  .describe(
    'Why the preview has no comparison. no_comparison_context: the routing worker returned no ' +
      'comparison context. no_benchmark_numbers: the routing worker did not send the benchmark ' +
      "numbers it decided from. policy_check_failed: the caller's routing policy could not be " +
      'checked for the candidates. The prediction and classification stay available.'
  );
export type AutoRoutingPreviewComparisonUnavailableReason = z.infer<
  typeof AutoRoutingPreviewComparisonUnavailableReasonSchema
>;

export const AutoRoutingPreviewComparisonCandidateSchema = BenchmarkPairSchema.extend({
  avgCostUsdPerBenchmarkCase: z
    .number()
    .nonnegative()
    .nullable()
    .describe(
      'Mean measured USD per benchmark case on the draft route, from observed benchmark spend; ' +
        'not a token-price estimate. Zero is a measured value. Null means unavailable, including ' +
        'a pair measured more than once on the route.'
    ),
  taskFit: z
    .enum(['meets_threshold', 'below_threshold'])
    .nullable()
    .describe(
      "meets_threshold when the published accuracy is at or above the publication's " +
        'minAccuracy, below_threshold otherwise. The accuracy is the score routing ranks by: for ' +
        "Efficient and Frontier a pooled estimate, the route's mean case score shrunk toward the " +
        "pair's router-wide average when the route has few cases. Routes held from older tables " +
        'may still carry unpooled values. Null means unavailable, including a pair measured more ' +
        'than once on the route.'
    ),
  benchmarkRuns: BenchmarkRunsSchema,
  predicted: z
    .boolean()
    .describe(
      "True only for the exact pair the preview selected, the response's model and predictedVariant."
    ),
  current: z
    .boolean()
    .describe(
      "True for the caller's verified current model. It marks an eligible row, or is appended " +
        'when the publication measures it.'
    ),
}).describe('One model and variant pair the caller may route to on the draft route.');

export const AutoRoutingPreviewComparisonsSchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z.literal('available'),
      tableVersion: z
        .string()
        .min(1)
        .describe('Version of the published routing table the preview decided from.'),
      tableGeneratedAt: TableGeneratedAtSchema,
      candidates: z
        .array(AutoRoutingPreviewComparisonCandidateSchema)
        .max(MAX_ROUTING_RECORD_CANDIDATES + 1)
        .describe(
          'Eligible pairs in routing order, unique by model and variant and filtered by the ' +
            "caller's routing policy, then the current model if appended. Empty when no " +
            'candidate is eligible and no current model is measured.'
        ),
    }),
    z.object({
      status: z.literal('unavailable'),
      reason: AutoRoutingPreviewComparisonUnavailableReasonSchema,
    }),
  ])
  .describe(
    'Benchmark comparison for a draft routing preview. It uses no usage or billing data and has ' +
      'no tier recommendation.'
  );
export type AutoRoutingPreviewComparisons = z.infer<typeof AutoRoutingPreviewComparisonsSchema>;
