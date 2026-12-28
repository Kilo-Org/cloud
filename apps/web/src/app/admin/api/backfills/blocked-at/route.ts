import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import { backfillBlockedAtBatch, countMissingBlockedAt } from '@/lib/backfills/blocked-at';

export type BlockedAtCountsResponse = {
  missing: number;
};

export type BlockedAtBackfillResponse = BackfillBatchResult;

export const GET = createBackfillCountRoute<BlockedAtCountsResponse>(async () => ({
  missing: await countMissingBlockedAt(),
}));

// One summary row for the run, plus one row per user a batch changed.
export const POST = createBackfillPostRoute<BlockedAtBackfillResponse>({
  job: 'blocked-at',
  run: ({ recordUserActions }) =>
    backfillBlockedAtBatch(async userIds => {
      await recordUserActions(userIds, 'user.blocked_at.backfill', 'Backfilled blocked_at');
    }),
});
