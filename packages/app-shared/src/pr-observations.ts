import * as z from 'zod';

export const PR_OBSERVATION_LIMIT = 200;
export const prObservationIdSchema = z
  .union([z.number().int().nonnegative(), z.string().max(20).regex(/^\d+$/)])
  .transform(String);
export const prObservationTextSchema = z.string().min(1).max(512);
export const prObservationShaSchema = z
  .string()
  .regex(/^[a-f\d]{40}$/i)
  .transform(value => value.toLowerCase());
export const prObservationTimestampSchema = z.iso.datetime({ offset: true });
export const prThreadStateSchema = z.enum(['unresolved', 'resolved', 'unknown']);
export const prUnavailableReasonSchema = z.enum(['checks', 'statuses', 'reviews']);
export type PrUnavailableReason = z.infer<typeof prUnavailableReasonSchema>;
export const prCheckRunStatusSchema = z.enum([
  'queued',
  'in_progress',
  'completed',
  'waiting',
  'pending',
  'requested',
]);
export const prCommitStatusStateSchema = z.enum(['pending', 'success', 'failure', 'error']);
export const prCheckOutcomeSchema = z.enum(['passed', 'failed', 'pending', 'skipped', 'unknown']);
export type PrCheckOutcome = z.infer<typeof prCheckOutcomeSchema>;
export const prCheckSchema = z.object({
  key: z.string().max(1050),
  id: prObservationIdSchema,
  attempt: z.number().int().positive(),
  at: prObservationTimestampSchema.nullable(),
  phase: z.number().int().min(0).max(2),
  failed: z.boolean(),
  outcome: prCheckOutcomeSchema.optional(),
});
const threadSchema = z.object({
  rootId: prObservationIdSchema,
  threadId: prObservationTextSchema.nullable(),
  state: prThreadStateSchema,
});
export const prMergeabilitySchema = z.object({
  headSha: prObservationShaSchema,
  baseSha: prObservationShaSchema,
  baseRef: z.string().min(1).max(512),
  mergeable: z.boolean().nullable(),
  state: z.string().max(100).nullable(),
  observedAt: prObservationTimestampSchema,
});
export type PrMergeability = z.infer<typeof prMergeabilitySchema>;
export const prObservationsSchema = z.object({
  version: z.literal(1),
  headSha: prObservationShaSchema.nullable(),
  checks: z.array(prCheckSchema).max(PR_OBSERVATION_LIMIT),
  threads: z.array(threadSchema).max(PR_OBSERVATION_LIMIT),
  threadsObserved: z.boolean(),
  threadsUnknown: z.boolean(),
  checksTruncated: z.boolean(),
  threadsTruncated: z.boolean(),
  checksObserved: z.boolean().optional(),
  checksComplete: z.boolean().optional(),
  threadsComplete: z.boolean().optional(),
  unavailable: z.array(prUnavailableReasonSchema).optional(),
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
  unavailable: z.array(prUnavailableReasonSchema).optional(),
});
export type PrObservationSummary = z.infer<typeof prObservationSummarySchema>;

export function resolvePrCheckOutcome(check: {
  failed: boolean;
  phase: number;
  outcome?: PrCheckOutcome | undefined;
}): PrCheckOutcome {
  if (check.outcome) return check.outcome;
  if (check.failed) return 'failed';
  return check.phase >= 2 ? 'unknown' : 'pending';
}

export function getPrObservationSummary(
  raw: unknown,
  currentHeadSha: string | null
): PrObservationSummary | null {
  const parsed = prObservationsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const state = parsed.data;
  const headMatches = state.headSha === currentHeadSha?.toLowerCase();
  const checksUnavailable =
    state.unavailable?.includes('checks') || state.unavailable?.includes('statuses');
  const reviewsUnavailable = state.unavailable?.includes('reviews');
  const checksObserved = headMatches && (state.checksObserved === true || state.checks.length > 0);
  let checks: PrObservationSummary['checks'] = null;
  if (checksObserved) {
    const counts = {
      total: state.checks.length,
      failed: 0,
      passed: 0,
      pending: 0,
      skipped: 0,
      unknown: 0,
    };
    for (const check of state.checks) {
      const outcome = resolvePrCheckOutcome(check);
      if (outcome === 'failed') counts.failed += 1;
      else if (outcome === 'passed') counts.passed += 1;
      else if (outcome === 'pending') counts.pending += 1;
      else if (outcome === 'skipped') counts.skipped += 1;
      else counts.unknown += 1;
    }
    checks = {
      ...counts,
      complete: state.checksComplete === true && !state.checksTruncated && !checksUnavailable,
    };
  }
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
