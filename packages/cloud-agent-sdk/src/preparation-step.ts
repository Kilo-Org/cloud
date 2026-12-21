import * as z from 'zod';
import { PREPARATION_OUTPUT_TAIL_MAX_BYTES } from './limits';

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
export const preparationStepStatusSchema = z.enum(['running', 'completed', 'failed']);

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
  snapshotCapturedAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  safeError: z.string().optional(),
  command: z.string().optional(),
  commandIndex: z.number().optional(),
  commandCount: z.number().optional(),
  outputTail: preparationOutputTailSchema.optional(),
  outputTruncated: z.boolean().optional(),
  exitCode: z.number().optional(),
});

export type PreparationStepKind = z.infer<typeof preparationStepKindSchema>;
export type PreparationStepStatus = z.infer<typeof preparationStepStatusSchema>;
export type PreparationStepSnapshot = z.infer<typeof preparationStepSchema>;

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
