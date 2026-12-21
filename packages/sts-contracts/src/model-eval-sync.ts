import * as z from 'zod';

/** Non-empty promotion identifier accepted by both the admin repull mutation and the Worker. */
export const ModelEvalPromotionNameSchema = z.string().min(1);

/** Body of the admin repull mutation and its Worker `POST /internal/sync` request. */
export const ModelEvalSyncRepullRequestSchema = z.object({
  promotionName: ModelEvalPromotionNameSchema,
});
export type ModelEvalSyncRepullRequest = z.infer<typeof ModelEvalSyncRepullRequestSchema>;

/** The Worker accepts an omitted/empty body, `{}`, or a named repull. */
export const ModelEvalSyncRequestSchema = z
  .object({ promotionName: ModelEvalPromotionNameSchema.optional() })
  .optional();
export type ModelEvalSyncRequest = z.infer<typeof ModelEvalSyncRequestSchema>;

/** The single success response contract the Worker emits and the web client parses. */
export const ModelEvalSyncResultSchema = z.object({
  success: z.literal(true),
  inserted: z.number().int().nonnegative(),
  alreadyHad: z.number().int().nonnegative(),
  cacheRecomputes: z.number().int().nonnegative(),
  fetched: z.number().int().nonnegative(),
});
export type ModelEvalSyncResult = z.infer<typeof ModelEvalSyncResultSchema>;

export const ModelEvalSyncErrorSchema = z.object({ error: z.string().optional() });
export type ModelEvalSyncError = z.infer<typeof ModelEvalSyncErrorSchema>;
