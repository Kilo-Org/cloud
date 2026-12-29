import * as z from 'zod';

/** The internal sync route path shared by the web sender and the Worker handler. */
export const MODEL_EVAL_INGEST_SYNC_PATH = '/internal/sync';

/**
 * The internal `POST /internal/sync` request body accepted by Model Eval Ingest. An absent or
 * empty body, `{}`, and `{ promotionName }` all name no promotion (sync new promotions); a
 * non-empty name re-pulls that one promotion.
 */
export const ModelEvalSyncRequestSchema = z.object({
  promotionName: z.string().min(1).optional(),
});
export type ModelEvalSyncRequest = z.infer<typeof ModelEvalSyncRequestSchema>;

/** The admin re-pull request: always names the promotion to re-pull. */
export const ModelEvalRepullRequestSchema = ModelEvalSyncRequestSchema.extend({
  promotionName: z.string().min(1),
});
export type ModelEvalRepullRequest = z.infer<typeof ModelEvalRepullRequestSchema>;

/** The sync counters Model Eval Ingest reports; all non-negative integers. */
export const ModelEvalSyncCountsSchema = z.object({
  inserted: z.number().int().nonnegative(),
  alreadyHad: z.number().int().nonnegative(),
  cacheRecomputes: z.number().int().nonnegative(),
  fetched: z.number().int().nonnegative(),
});
export type ModelEvalSyncCounts = z.infer<typeof ModelEvalSyncCountsSchema>;

/** The `POST /internal/sync` success response. */
export const ModelEvalSyncResultSchema = ModelEvalSyncCountsSchema.extend({
  success: z.literal(true),
});
export type ModelEvalSyncResult = z.infer<typeof ModelEvalSyncResultSchema>;

/** An internal error body. */
export const ModelEvalSyncErrorSchema = z.object({ error: z.string().optional() });
export type ModelEvalSyncError = z.infer<typeof ModelEvalSyncErrorSchema>;
