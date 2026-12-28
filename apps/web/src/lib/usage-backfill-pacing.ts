import * as z from 'zod';

export const BATCH_ROWS = { min: 100, max: 5_000 } as const;
export const INTERVAL_MS = { min: 500, max: 10_000 } as const;
export const RUN_BUDGET_MS = 50_000;

export const BackfillPacing = z.object({
  batchRows: z.int().min(BATCH_ROWS.min).max(BATCH_ROWS.max),
  intervalMs: z.int().min(INTERVAL_MS.min).max(INTERVAL_MS.max),
});
export type BackfillPacing = z.infer<typeof BackfillPacing>;

export const DEFAULT_BACKFILL_PACING: BackfillPacing = { batchRows: 500, intervalMs: 5_000 };

export function maxBackfillBatches(intervalMs: number) {
  return Math.ceil(RUN_BUDGET_MS / intervalMs);
}
