import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { listBlacklistedDomains } from '@kilocode/web-shared/lib/blacklist-domains-config';
import {
  backfillBlockBlacklistedDomainsBatch,
  findBlacklistedEmailHosts,
  type BlockBlacklistedDomainsBackfillResponse,
} from '@/lib/abuse/block-blacklisted-domains';
import { createBackfillCountRoute, createBackfillPostRoute } from '@/lib/backfills/admin-route';

export const maxDuration = 180;

export type BlockBlacklistedDomainsCountsResponse = {
  unblocked: number;
};

export const GET = createBackfillCountRoute<BlockBlacklistedDomainsCountsResponse>(async () => {
  const domains = await listBlacklistedDomains(readDb);
  if (domains.length === 0) {
    return { unblocked: 0 };
  }

  const matchingHosts = await findBlacklistedEmailHosts(domains, readDb);
  return { unblocked: matchingHosts.reduce((sum, row) => sum + row.count, 0) };
});

// One summary row for the run, plus one row per user a batch blocked.
export const POST = createBackfillPostRoute<BlockBlacklistedDomainsBackfillResponse>({
  job: 'block-blacklisted-domains',
  run: async ({ user, recordUserActions, addAuditMetadata }) => {
    const deadlineAt = Date.now() + (maxDuration - 30) * 1000;
    const domains = await listBlacklistedDomains();
    addAuditMetadata({ blacklistedDomainCount: domains.length });
    return backfillBlockBlacklistedDomainsBatch({
      actorId: user.id,
      deadlineAt,
      domains,
      onBlocked: async userIds => {
        await recordUserActions(
          userIds,
          'user.domain_block',
          'Blocked for a blacklisted email domain'
        );
      },
    });
  },
});
