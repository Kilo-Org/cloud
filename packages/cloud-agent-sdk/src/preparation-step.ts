import * as z from 'zod';
import { PREPARATION_OUTPUT_TAIL_MAX_BYTES, PREPARATION_SNAPSHOT_TIMESTAMP_MAX } from './limits';

export const PREPARATION_MAX_DETAIL_LENGTH = 16_384;

/**
 * A snapshot's retained tail carries the same byte budget the client applies
 * when it trims step output. The character maximum is a cheap first pass: a
 * string can never encode to fewer bytes than it has characters, so anything
 * rejected there would fail the byte check too.
 */
const preparationOutputTailSchema = z
  .string()
  .max(PREPARATION_OUTPUT_TAIL_MAX_BYTES)
  .refine(
    value => new TextEncoder().encode(value).byteLength <= PREPARATION_OUTPUT_TAIL_MAX_BYTES,
    { message: `Output tail cannot exceed ${PREPARATION_OUTPUT_TAIL_MAX_BYTES} UTF-8 bytes` }
  );

export const preparationStepKindSchema = z.enum(['phase', 'setup_command']);
export type PreparationStepKind = z.infer<typeof preparationStepKindSchema>;

export const preparationStepStatusSchema = z.enum(['running', 'completed', 'failed']);
export type PreparationStepStatus = z.infer<typeof preparationStepStatusSchema>;

export const preparationAttemptStatusSchema = z.enum(['running', 'completed', 'failed']);
export type PreparationAttemptStatus = z.infer<typeof preparationAttemptStatusSchema>;

export const preparationStepSchema = z.object({
  id: z.string(),
  key: z.string(),
  kind: preparationStepKindSchema,
  label: z.string(),
  status: preparationStepStatusSchema,
  startedAt: z.number(),
  startedRevision: z.number().optional(),
  parentStepId: z.string().optional(),
  completedAt: z.number().optional(),
  revision: z.number(),
  latestDetail: z.string().max(PREPARATION_MAX_DETAIL_LENGTH).optional(),
  snapshotCapturedAt: z
    .number()
    .int()
    .nonnegative()
    .max(PREPARATION_SNAPSHOT_TIMESTAMP_MAX)
    .optional(),
  safeError: z.string().optional(),
  command: z.string().optional(),
  commandIndex: z.number().optional(),
  commandCount: z.number().optional(),
  outputTail: preparationOutputTailSchema.optional(),
  outputTruncated: z.boolean().optional(),
  exitCode: z.number().optional(),
});
export type PreparationStepSnapshot = z.infer<typeof preparationStepSchema>;

/**
 * The page's copy of one preparation attempt, steps included, so the page
 * transform can carry them through. Each step is validated with the exact
 * schema the live `preparing` event uses, so the two boundaries cannot drift:
 * the rows the page carries are already inside the live bounds (the
 * control-plane route caps each detail line, ingest guards the capture time to
 * an integer, and the page strips output tails).
 */
export const preparationAttemptBaseSchema = z.object({
  id: z.string(),
  triggerMessageId: z.string(),
  status: preparationAttemptStatusSchema,
  startedAt: z.number(),
  completedAt: z.number().optional(),
  safeError: z.string().optional(),
  revision: z.number(),
});
export type PreparationAttemptBase = z.infer<typeof preparationAttemptBaseSchema>;

export const preparationAttemptPageSchema = preparationAttemptBaseSchema.extend({
  steps: z.array(preparationStepSchema),
});
export type PreparationAttempt = z.infer<typeof preparationAttemptPageSchema>;
