import * as z from 'zod';

export const PR_OBSERVATION_LIMIT = 200;
export const PR_OBSERVATION_SUMMARY_VERSION = 1;
const id = z
  .union([z.number().int().nonnegative(), z.string().max(20).regex(/^\d+$/)])
  .transform(String);
const text = z.string().min(1).max(512);
const sha = z
  .string()
  .regex(/^[a-f\d]{40}$/i)
  .transform(value => value.toLowerCase());
const timestamp = z.iso.datetime({ offset: true });
export const prCheckOutcomeSchema = z.enum(['passed', 'failed', 'pending', 'skipped', 'unknown']);
export type PrCheckOutcome = z.infer<typeof prCheckOutcomeSchema>;
export const prCheckSchema = z.object({
  key: z.string().max(1050),
  id,
  attempt: z.number().int().positive(),
  at: timestamp.nullable(),
  phase: z.number().int().min(0).max(2),
  failed: z.boolean(),
  outcome: prCheckOutcomeSchema.optional(),
});
const threadSchema = z.object({
  rootId: id,
  threadId: text.nullable(),
  state: z.enum(['unresolved', 'resolved', 'unknown']),
});
const unavailableSchema = z.enum(['checks', 'statuses', 'reviews']);
export const prMergeabilitySchema = z.object({
  headSha: sha,
  baseSha: sha,
  baseRef: z.string().min(1).max(512),
  mergeable: z.boolean().nullable(),
  state: z.string().max(100).nullable(),
  observedAt: timestamp,
});
export type PrMergeability = z.infer<typeof prMergeabilitySchema>;
export const prObservationsSchema = z.object({
  version: z.literal(1),
  headSha: sha.nullable(),
  checks: z.array(prCheckSchema).max(PR_OBSERVATION_LIMIT),
  threads: z.array(threadSchema).max(PR_OBSERVATION_LIMIT),
  threadsObserved: z.boolean(),
  threadsUnknown: z.boolean(),
  checksTruncated: z.boolean(),
  threadsTruncated: z.boolean(),
  checksObserved: z.boolean().optional(),
  checksComplete: z.boolean().optional(),
  threadsComplete: z.boolean().optional(),
  unavailable: z.array(unavailableSchema).optional(),
  mergeability: prMergeabilitySchema.optional(),
});
export type PrObservations = z.infer<typeof prObservationsSchema>;
const summaryCheckSchema = z.object({
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative().optional(),
  pending: z.number().int().nonnegative().optional(),
  skipped: z.number().int().nonnegative().optional(),
  unknown: z.number().int().nonnegative().optional(),
  complete: z.boolean().optional(),
});
export const prObservationSummarySchema = z.object({
  checks: summaryCheckSchema.nullable(),
  unresolvedThreads: z.number().int().nonnegative().nullable(),
  truncated: z.boolean(),
  threadsComplete: z.boolean().optional(),
  mergeability: prMergeabilitySchema.nullable().optional(),
  unavailable: z.array(unavailableSchema).optional(),
});
export type PrObservationSummary = z.infer<typeof prObservationSummarySchema>;

/**
 * Precomputed, head-independent inputs for `getPrObservationSummary`. Stored
 * inside `pr_observations.summary`; mergeability is deliberately kept outside
 * because webhooks can update it with a mergeability-only `jsonb_set`.
 *
 * The version literal gates both the SQL envelope projection (which discards
 * the full payload) and the envelope parse so an incompatible future schema
 * falls back to reading the full observations instead of trusting stale counts.
 */
export const prObservationSummaryCacheSchema = z.object({
  version: z.literal(PR_OBSERVATION_SUMMARY_VERSION),
  headSha: sha.nullable(),
  checks: summaryCheckSchema.nullable(),
  checksTruncated: z.boolean(),
  threadsObserved: z.boolean(),
  threadsUnknown: z.boolean(),
  unresolvedThreads: z.number().int().nonnegative().nullable(),
  threadsTruncated: z.boolean(),
  threadsComplete: z.boolean().optional(),
  unavailable: z.array(unavailableSchema).optional(),
});
export type PrObservationSummaryCache = z.infer<typeof prObservationSummaryCacheSchema>;

/** The compact JSONB envelope projected by read-only session and workspace queries. */
export const prObservationEnvelopeSchema = z.object({
  summary: prObservationSummaryCacheSchema,
  mergeability: prMergeabilitySchema.optional(),
});
export type PrObservationEnvelope = z.infer<typeof prObservationEnvelopeSchema>;

export function resolvePrCheckOutcome(check: {
  failed: boolean;
  phase: number;
  outcome?: PrCheckOutcome | undefined;
}): PrCheckOutcome {
  if (check.outcome) return check.outcome;
  if (check.failed) return 'failed';
  return check.phase >= 2 ? 'unknown' : 'pending';
}

function summarizeChecks(
  checks: PrObservations['checks'],
  complete: boolean
): NonNullable<PrObservationSummary['checks']> {
  const counts = {
    total: checks.length,
    failed: 0,
    passed: 0,
    pending: 0,
    skipped: 0,
    unknown: 0,
  };
  for (const check of checks) {
    const outcome = resolvePrCheckOutcome(check);
    if (outcome === 'failed') counts.failed += 1;
    else if (outcome === 'passed') counts.passed += 1;
    else if (outcome === 'pending') counts.pending += 1;
    else if (outcome === 'skipped') counts.skipped += 1;
    else counts.unknown += 1;
  }
  return { ...counts, complete };
}

/**
 * Build the compact summary persisted alongside raw observations. It captures
 * everything in `getPrObservationSummary` that does not depend on the head SHA
 * supplied by the reader.
 */
export function summarizePrObservations(state: PrObservations): PrObservationSummaryCache {
  const checksUnavailable =
    state.unavailable?.includes('checks') || state.unavailable?.includes('statuses');
  const reviewsUnavailable = state.unavailable?.includes('reviews');
  const checksObserved = state.checksObserved === true || state.checks.length > 0;
  const checks = checksObserved
    ? summarizeChecks(
        state.checks,
        state.checksComplete === true && !state.checksTruncated && !checksUnavailable
      )
    : null;
  const unknownThreads =
    state.threadsUnknown || state.threads.some(thread => thread.state === 'unknown');
  const unavailable =
    state.unavailable && state.unavailable.length > 0 ? state.unavailable : undefined;
  return {
    version: PR_OBSERVATION_SUMMARY_VERSION,
    headSha: state.headSha,
    checks,
    checksTruncated: state.checksTruncated,
    threadsObserved: state.threadsObserved,
    threadsUnknown: unknownThreads,
    unresolvedThreads:
      state.threadsObserved && !unknownThreads
        ? state.threads.filter(thread => thread.state === 'unresolved').length
        : null,
    threadsTruncated: state.threadsTruncated,
    ...(state.threadsObserved
      ? {
          threadsComplete:
            state.threadsComplete === true &&
            !unknownThreads &&
            !state.threadsTruncated &&
            !reviewsUnavailable,
        }
      : {}),
    ...(unavailable ? { unavailable } : {}),
  };
}

/** Attach the compact summary to observations before persisting them. */
export function withPrObservationSummary<T extends PrObservations>(
  state: T
): T & { summary: PrObservationSummaryCache } {
  return { ...state, summary: summarizePrObservations(state) };
}

function getPrObservationSummaryFromEnvelope(
  envelope: PrObservationEnvelope,
  currentHeadSha: string | null
): PrObservationSummary | null {
  const normalizedHeadSha = currentHeadSha?.toLowerCase();
  const cached = envelope.summary;
  const headMatches = cached.headSha === normalizedHeadSha;
  const checks = headMatches ? cached.checks : null;
  const mergeability =
    envelope.mergeability === undefined
      ? undefined
      : envelope.mergeability.headSha === normalizedHeadSha
        ? envelope.mergeability
        : null;
  const unavailable = cached.unavailable;
  if (checks === null && !cached.threadsObserved && !mergeability && !unavailable?.length) {
    return null;
  }
  const summary: PrObservationSummary = {
    checks,
    unresolvedThreads:
      cached.threadsObserved && !cached.threadsUnknown ? cached.unresolvedThreads : null,
    truncated:
      (headMatches && cached.checksTruncated) ||
      cached.threadsTruncated ||
      cached.threadsUnknown ||
      (unavailable?.length ?? 0) > 0,
  };
  if (cached.threadsObserved) summary.threadsComplete = cached.threadsComplete === true;
  if (mergeability !== undefined) summary.mergeability = mergeability;
  if (unavailable && unavailable.length > 0) summary.unavailable = unavailable;
  return summary;
}

export function getPrObservationSummary(
  raw: unknown,
  currentHeadSha: string | null
): PrObservationSummary | null {
  const envelope = prObservationEnvelopeSchema.safeParse(raw);
  if (envelope.success) return getPrObservationSummaryFromEnvelope(envelope.data, currentHeadSha);
  const parsed = prObservationsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const state = parsed.data;
  const headMatches = state.headSha === currentHeadSha?.toLowerCase();
  const checksUnavailable =
    state.unavailable?.includes('checks') || state.unavailable?.includes('statuses');
  const reviewsUnavailable = state.unavailable?.includes('reviews');
  const checksObserved = headMatches && (state.checksObserved === true || state.checks.length > 0);
  const checks = checksObserved
    ? summarizeChecks(
        state.checks,
        state.checksComplete === true && !state.checksTruncated && !checksUnavailable
      )
    : null;
  const mergeability =
    state.mergeability === undefined
      ? undefined
      : state.mergeability.headSha === currentHeadSha?.toLowerCase()
        ? state.mergeability
        : null;
  if (checks === null && !state.threadsObserved && !mergeability && !state.unavailable?.length)
    return null;
  const unknownThreads =
    state.threadsUnknown || state.threads.some(thread => thread.state === 'unknown');
  const summary: PrObservationSummary = {
    checks,
    unresolvedThreads:
      state.threadsObserved && !unknownThreads
        ? state.threads.filter(thread => thread.state === 'unresolved').length
        : null,
    truncated:
      (headMatches && state.checksTruncated) ||
      state.threadsTruncated ||
      unknownThreads ||
      (state.unavailable?.length ?? 0) > 0,
  };
  if (state.threadsObserved)
    summary.threadsComplete =
      state.threadsComplete === true &&
      !unknownThreads &&
      !state.threadsTruncated &&
      !reviewsUnavailable;
  if (mergeability !== undefined) summary.mergeability = mergeability;
  if (state.unavailable && state.unavailable.length > 0) summary.unavailable = state.unavailable;
  return summary;
}
