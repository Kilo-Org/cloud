import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillSafetyIdentifiersBatch,
  countMissingSafetyIdentifiers,
} from '@/lib/backfills/safety-identifiers';

export type SafetyIdentifierCountsResponse = {
  missing: number;
};

export type BackfillBatchResponse = BackfillBatchResult;

export const GET = createBackfillCountRoute<SafetyIdentifierCountsResponse>(async () => ({
  missing: await countMissingSafetyIdentifiers(),
}));

// The batch updates rows without returning which, so the row carries the count.
export const POST = createBackfillPostRoute<BackfillBatchResponse>({
  job: 'safety-identifiers',
  run: () => backfillSafetyIdentifiersBatch(),
});
