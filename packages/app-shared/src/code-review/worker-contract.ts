// Shared Code Review Worker HTTP response contract (web client + worker).
import * as z from 'zod';

/** Worker lifecycle statuses reported over HTTP (the wider UI/DB set is in status.ts). */
export const CODE_REVIEW_WORKER_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const;
export type CodeReviewWorkerStatus = (typeof CODE_REVIEW_WORKER_STATUSES)[number];
const CodeReviewWorkerStatusSchema = z.enum(CODE_REVIEW_WORKER_STATUSES);

export const CodeReviewWorkerDispatchResponseSchema = z.object({
  reviewId: z.string(),
  attemptId: z.string().optional(),
  status: CodeReviewWorkerStatusSchema,
});
export type CodeReviewWorkerDispatchResponse = z.infer<
  typeof CodeReviewWorkerDispatchResponseSchema
>;

export const CodeReviewWorkerActionResponseSchema = z.looseObject({
  success: z.boolean(),
  reviewId: z.string(),
});
export type CodeReviewWorkerActionResponse = z.infer<typeof CodeReviewWorkerActionResponseSchema>;

export const CodeReviewWorkerStatusResponseSchema = CodeReviewWorkerDispatchResponseSchema.extend({
  sessionId: z.string().optional(),
  cliSessionId: z.string().optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  model: z.string().optional(),
  totalTokensIn: z.number().optional(),
  totalTokensOut: z.number().optional(),
  totalCost: z.number().optional(),
  errorMessage: z.string().optional(),
  terminalReason: z.string().optional(),
});
export type CodeReviewWorkerStatusResponse = z.infer<typeof CodeReviewWorkerStatusResponseSchema>;
