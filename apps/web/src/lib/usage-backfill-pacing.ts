import * as z from 'zod';

export const BATCH_ROW_OPTIONS = [250, 500, 1_000] as const;
export const INTERVAL_MS_OPTIONS = [1_000, 2_000, 5_000, 10_000] as const;
export const RUN_BUDGET_MS = 50_000;

export const BackfillPacing = z.object({
  batchRows: z.literal(BATCH_ROW_OPTIONS),
  intervalMs: z.literal(INTERVAL_MS_OPTIONS),
});
export type BackfillPacing = z.infer<typeof BackfillPacing>;

export const DEFAULT_BACKFILL_PACING: BackfillPacing = { batchRows: 500, intervalMs: 5_000 };

export function maxBackfillBatches(intervalMs: number) {
  return Math.ceil(RUN_BUDGET_MS / intervalMs);
}
