import { createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import { backfillBlockedAtBatch } from '@/lib/backfills/blocked-at';

export type BlockedAtBackfillResponse = BackfillBatchResult;

// One summary row for the run, plus one row per user a batch changed.
export const POST = createBackfillPostRoute<BlockedAtBackfillResponse>({
  job: 'blocked-at',
  run: ({ recordUserActions }) =>
    backfillBlockedAtBatch(async userIds => {
      await recordUserActions(userIds, 'user.blocked_at.backfill', 'Backfilled blocked_at');
    }),
});
