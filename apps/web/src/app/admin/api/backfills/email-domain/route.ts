import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import { backfillEmailDomainBatch, countMissingEmailDomains } from '@/lib/backfills/email-domain';

export type EmailDomainCountsResponse = {
  missing: number;
};

export type EmailDomainBackfillResponse = BackfillBatchResult;

export const GET = createBackfillCountRoute<EmailDomainCountsResponse>(async () => ({
  missing: await countMissingEmailDomains(),
}));

// The batch updates rows without returning which, so the row carries the count.
export const POST = createBackfillPostRoute<EmailDomainBackfillResponse>({
  job: 'email-domain',
  run: () => backfillEmailDomainBatch(),
});
