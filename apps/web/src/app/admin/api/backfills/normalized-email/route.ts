import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillNormalizedEmailBatch,
  countMissingNormalizedEmails,
} from '@/lib/backfills/normalized-email';

export type NormalizedEmailCountsResponse = {
  missing: number;
};

export type NormalizedEmailBackfillResponse = BackfillBatchResult;

export const GET = createBackfillCountRoute<NormalizedEmailCountsResponse>(async () => ({
  missing: await countMissingNormalizedEmails(),
}));

// The batch updates rows without returning which, so the row carries the count.
export const POST = createBackfillPostRoute<NormalizedEmailBackfillResponse>({
  job: 'normalized-email',
  run: () => backfillNormalizedEmailBatch(),
});
