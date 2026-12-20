import * as z from 'zod';
import { preparationStepSchema, type PreparationStepSnapshot } from './preparation-step';

export const preparationAttemptStatusSchema = z.enum(['running', 'completed', 'failed']);

/**
 * The attempt fields shared by the live `attempt_snapshot` action and the page
 * payload. One declaration keeps both boundaries in lockstep as the attempt
 * contract grows.
 */
export const preparationAttemptMetadataSchema = z.object({
  id: z.string(),
  triggerMessageId: z.string(),
  status: preparationAttemptStatusSchema,
  startedAt: z.number(),
  completedAt: z.number().optional(),
  safeError: z.string().optional(),
  revision: z.number(),
});

/** The attempt record a page carries, steps included. */
export const preparationAttemptSchema = preparationAttemptMetadataSchema.extend({
  steps: z.array(preparationStepSchema),
});

export type PreparationAttemptStatus = z.infer<typeof preparationAttemptStatusSchema>;
export type PreparationAttempt = z.infer<typeof preparationAttemptSchema>;

/**
 * Steps `ensureWrapper` emits unconditionally on every message delivery, even
 * when reusing a warm sandbox/wrapper. Their presence alone does not prove a
 * cold start happened.
 */
const SYNTHETIC_PREPARATION_STEPS = new Set<PreparationStepSnapshot['key']>([
  'sandbox_provision',
  'sandbox_boot',
]);

/**
 * A completed attempt that only ever ran the always-on sandbox acquisition/boot
 * markers performed no real environment provisioning (warm reuse). Hide its
 * "Environment prepared" indicator so it surfaces only true cold starts.
 * Running attempts are never treated as no-ops: their substantive steps may
 * still arrive, and hiding them would risk suppressing live cold-start progress.
 */
export function isNoOpCompletedPreparationAttempt(attempt: PreparationAttempt): boolean {
  if (attempt.status !== 'completed') return false;
  return attempt.steps.every(step => SYNTHETIC_PREPARATION_STEPS.has(step.key));
}

/**
 * The control plane settled a preparation route because the user pressed
 * Stop. It stores the reason code itself, so a reader that renders the attempt
 * or the replayed cloud status would otherwise show the raw code as a failure.
 */
export const PREPARATION_CANCELLED_CODE = 'preparation_cancelled';
export const PREPARATION_CANCELLED_MESSAGE = 'Environment preparation was stopped';

export function isPreparationCancellation(value: string | undefined): boolean {
  if (value === undefined) return false;
  const text = value.trim();
  return text === PREPARATION_CANCELLED_CODE || text === PREPARATION_CANCELLED_MESSAGE;
}
