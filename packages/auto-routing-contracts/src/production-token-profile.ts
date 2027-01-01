import * as z from 'zod';

/**
 * Per-request mean token counts (fractional values are intentional).
 * `uncachedInputTokens` and `cachedInputTokens` are disjoint; total input tokens are their sum.
 */
export const ProductionTokenProfileSchema = z.object({
  uncachedInputTokens: z.number().nonnegative(),
  cachedInputTokens: z.number().nonnegative(),
});
export type ProductionTokenProfile = z.infer<typeof ProductionTokenProfileSchema>;
