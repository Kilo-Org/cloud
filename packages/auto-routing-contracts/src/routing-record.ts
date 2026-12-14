import * as z from 'zod';
import { AutoRoutingModeSchema } from './router';

/**
 * Where the decision's task labels came from:
 * - `fresh`: a classification made for this request, including a turn-one speculative one.
 * - `cached`: a classification already stored for the same content.
 * - `sticky`: the decision kept the session's current model from its stored route without using
 *   this request's classification; its labels are that route's.
 */
export const AutoRoutingLabelSourceSchema = z.enum(['fresh', 'cached', 'sticky']);
export type AutoRoutingLabelSource = z.infer<typeof AutoRoutingLabelSourceSchema>;

export const AutoRoutingModeSourceSchema = z.enum(['org', 'user', 'default']);

/**
 * Why the fresh pick ran in a different mode than the configured one:
 * - `low_confidence`: the classifier's confidence was below the table's threshold, so the engine
 *   ranked by accuracy instead.
 * - `no_candidate_meets_threshold`: `cheapest` found no candidate above the accuracy bar and fell
 *   through to the most accurate one.
 */
export const AutoRoutingModeOverrideSchema = z.enum([
  'low_confidence',
  'no_candidate_meets_threshold',
]);

// Bounds the reported candidates; `candidateCount` carries the full number.
export const MAX_ROUTING_RECORD_CANDIDATES = 10;

const RoutingRecordCandidateSchema = z.object({
  model: z.string().min(1),
  variant: z.string().min(1).nullable(),
  // Benchmark accuracy for this route, 0 to 1.
  accuracy: z.number(),
  // Mean benchmark cost in USD per benchmark case, not per request.
  avgCostUsd: z.number(),
  // USD per request as the engine ranked it, null when the candidate had none. When the engine
  // repriced for this request, a priced candidate is its benchmark cost plus this request's prompt
  // charged as uncached input; an unpriced one keeps the table's published estimate, else its
  // benchmark average. Otherwise it is the table's published estimate.
  estimatedRequestCostUsd: z.number().nullable(),
});

/**
 * Decision-time context that the rest of the decision
 * response does not already carry. The labels, `switchReason`, `tableVersion` and `fallback` stay
 * on the decision, and the classifier attributes on `classifierResult` (null for a `sticky` pick,
 * which has no classification of its own). It describes the decision, not the inference: whether
 * the gateway then served this model, a fallback or nothing is the gateway's to record. It is
 * fixed when the decision is returned; a later background check never changes it.
 *
 * `switched` is true when Auto chose a different model or variant than the session's incumbent,
 * the model the engine compared this decision with, and is true exactly when the decision's
 * `switchReason` is set. A model-only incumbent compares models only. Keeping the incumbent is
 * `false` even when the engine serves it at a different reasoning variant. It is null when there
 * was no incumbent: the session's first pick, or one whose stored state expired.
 *
 * `candidates` is the first `MAX_ROUTING_RECORD_CANDIDATES` entries in engine order after
 * eligibility filters, variant mapping and any request repricing. `candidateCount` is that full
 * set's size before the reporting cap. The list is not re-sorted by the effective mode
 * (`mode.effective`): `best_accuracy` and `cheapest` choose across the full set, so their
 * `freshPick` may be outside the reported prefix. A kept incumbent may also be outside it;
 * the decision's model and variant remain authoritative for the chosen pair. A `sticky` label
 * source ranks the stored route with no confidence, so its `override` is never `low_confidence`.
 */
export const AutoRoutingRecordSchema = z.object({
  labelSource: AutoRoutingLabelSourceSchema,
  switched: z.boolean().nullable(),
  mode: z
    .object({
      // The mode resolved from settings before the engine ran.
      configured: AutoRoutingModeSchema,
      source: AutoRoutingModeSourceSchema,
      // The mode the fresh pick actually ranked by.
      effective: AutoRoutingModeSchema,
      override: AutoRoutingModeOverrideSchema.nullable(),
    })
    .nullable(),
  freshPick: z
    .object({ model: z.string().min(1), variant: z.string().min(1).nullable() })
    .nullable(),
  candidates: z.array(RoutingRecordCandidateSchema).max(MAX_ROUTING_RECORD_CANDIDATES).nullable(),
  candidateCount: z.number().int().nonnegative().nullable(),
});
export type AutoRoutingRecord = z.infer<typeof AutoRoutingRecordSchema>;

/**
 * The record a custom pool's fallback produces. It ranked nothing, so it has no fresh pick, mode
 * override, switch or candidates; consumers read those as unknown. `labelSource` is null when
 * classification was unavailable. The mode is the pool's own, with its owner scope as source.
 */
export const CustomRouterFallbackRecordSchema = z.object({
  labelSource: AutoRoutingLabelSourceSchema.nullable(),
  mode: z.object({
    configured: AutoRoutingModeSchema,
    source: AutoRoutingModeSourceSchema,
  }),
});
export type CustomRouterFallbackRecord = z.infer<typeof CustomRouterFallbackRecordSchema>;

const unknownWhenInvalid = <T extends z.ZodType>(schema: T) => schema.nullable().catch(null);

const ConsumerRoutingCandidatesSchema = z
  .array(unknownWhenInvalid(RoutingRecordCandidateSchema))
  .max(MAX_ROUTING_RECORD_CANDIDATES)
  .transform(entries => {
    const valid = entries.filter(entry => entry !== null);
    return entries.length > 0 && valid.length === 0 ? null : valid;
  });

/**
 * How a consumer reads the record: each missing or invalid field becomes unknown on its own, and
 * a record that is not an object reads as `undefined`, like a missing one. A record can therefore
 * never reject the decision around it or change routing.
 * Within a bounded candidate array, malformed entries are omitted and valid siblings retain
 * their order. Over-limit arrays and nonempty arrays with no valid entries read as null, as do
 * missing, null or non-array values. An explicit empty array stays empty. Recovery never changes
 * `candidateCount`, which describes the engine's full set rather than this partial report.
 */
export const OptionalAutoRoutingRecordSchema = z
  .object({
    labelSource: unknownWhenInvalid(AutoRoutingLabelSourceSchema),
    switched: unknownWhenInvalid(z.boolean()),
    mode: unknownWhenInvalid(
      z.object({
        configured: unknownWhenInvalid(AutoRoutingModeSchema),
        source: unknownWhenInvalid(AutoRoutingModeSourceSchema),
        effective: unknownWhenInvalid(AutoRoutingModeSchema),
        override: unknownWhenInvalid(AutoRoutingModeOverrideSchema),
      })
    ),
    freshPick: unknownWhenInvalid(
      z.object({
        model: unknownWhenInvalid(z.string().min(1)),
        variant: unknownWhenInvalid(z.string().min(1)),
      })
    ),
    candidates: unknownWhenInvalid(ConsumerRoutingCandidatesSchema),
    candidateCount: unknownWhenInvalid(z.number().int().nonnegative()),
  })
  .optional()
  .catch(undefined);
