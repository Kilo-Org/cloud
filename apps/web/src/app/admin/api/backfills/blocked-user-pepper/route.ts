import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillBlockedUserPepperBatch,
  countMissingBlockedUserPeppers,
} from '@/lib/backfills/blocked-user-pepper';

export type BlockedUserPepperCountsResponse = {
  missing: number;
};

export type BlockedUserPepperBackfillResponse = BackfillBatchResult;

export const GET = createBackfillCountRoute<BlockedUserPepperCountsResponse>(async () => ({
  missing: await countMissingBlockedUserPeppers(),
}));

// One summary row for the run, plus one row per user whose tokens it revoked.
export const POST = createBackfillPostRoute<BlockedUserPepperBackfillResponse>({
  job: 'blocked-user-pepper',
  run: ({ recordUserActions }) =>
    backfillBlockedUserPepperBatch(async userIds => {
      await recordUserActions(
        userIds,
        'user.api_token_pepper.backfill',
        'Assigned an API token pepper to a blocked user'
      );
    }),
});
