import { sanitizedExceptionName } from '@kilocode/worker-utils/scheduled-job-observability';
import { listBlacklistedDomains } from '@kilocode/web-shared/lib/blacklist-domains-config';
import { backfillBlockBlacklistedDomainsBatch } from '@/lib/abuse/block-blacklisted-domains';
import { getPostgresErrorCode } from '@/lib/db-errors';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import { backfillAppReportedMessageOwnershipBatch } from '@/lib/backfills/app-reported-message-ownership';
import { backfillBlockedAtBatch } from '@/lib/backfills/blocked-at';
import { backfillBlockedUserPepperBatch } from '@/lib/backfills/blocked-user-pepper';
import { backfillEmailDomainBatch } from '@/lib/backfills/email-domain';
import { BACKFILL_JOBS, BACKFILL_MANIFEST, type BackfillJobId } from '@/lib/backfills/manifest';
import { backfillNormalizedEmailBatch } from '@/lib/backfills/normalized-email';
import { backfillSafetyIdentifiersBatch } from '@/lib/backfills/safety-identifiers';

type ScheduledBackfill = {
  name: string;
  run: (deadlineAt: number) => Promise<BackfillBatchResult>;
};

/** Caps the recurring Redis keyspace scan so it cannot starve later work. */
const BOT_IDENTITY_TTL_BACKFILL_BUDGET_MS = 20_000;

// Exhaustive: adding a job to the manifest fails compilation until its runner is registered.
const backfillHandlers: Record<BackfillJobId, ScheduledBackfill['run']> = {
  'normalized-email': deadlineAt => backfillNormalizedEmailBatch(deadlineAt),
  'email-domain': deadlineAt => backfillEmailDomainBatch(deadlineAt),
  'block-blacklisted-domains': async deadlineAt =>
    backfillBlockBlacklistedDomainsBatch({
      deadlineAt,
      actorId: null,
      domains: await listBlacklistedDomains(),
    }),
  'blocked-at': deadlineAt => backfillBlockedAtBatch(undefined, deadlineAt),
  'blocked-user-pepper': deadlineAt => backfillBlockedUserPepperBatch(undefined, deadlineAt),
  'safety-identifiers': deadlineAt => backfillSafetyIdentifiersBatch(deadlineAt),
};

const EMAIL_DOMAIN_BACKFILL = BACKFILL_MANIFEST['email-domain'].scheduledName;
const BLACKLISTED_DOMAINS_BACKFILL = BACKFILL_MANIFEST['block-blacklisted-domains'].scheduledName;

// Email domains are filled before blacklisted domains are blocked.
const scheduledBackfills: ScheduledBackfill[] = [
  ...BACKFILL_JOBS.map(job => ({
    name: BACKFILL_MANIFEST[job].scheduledName,
    run: backfillHandlers[job],
  })),
  {
    name: 'app_reported_messages_ownership',
    run: deadlineAt => backfillAppReportedMessageOwnershipBatch(deadlineAt),
  },
  {
    name: 'bot_identity_ttl',
    run: async deadlineAt => {
      const [{ backfillKiloUserLinkTtls }, { getBotState }] = await Promise.all([
        import('@/lib/bot-identity'),
        import('@/lib/bot/state'),
      ]);
      const budgetDeadline = Math.min(deadlineAt, Date.now() + BOT_IDENTITY_TTL_BACKFILL_BUDGET_MS);
      const result = await backfillKiloUserLinkTtls(getBotState(), { deadlineMs: budgetDeadline });
      return { processed: result.processed, remaining: result.remaining };
    },
  },
];

export type ScheduledBackfillOutcome = { name: string } & (
  | ({ status: 'completed' } & BackfillBatchResult)
  | { status: 'failed' }
  | { status: 'skipped' }
);

/**
 * Runs one batch of every backfill; a failing backfill does not stop the others. Backfills not
 * started by `deadlineAt` are skipped so the run can report before the function is killed.
 */
async function runScheduledBackfill(
  { name, run }: ScheduledBackfill,
  deadlineAt: number
): Promise<ScheduledBackfillOutcome> {
  if (Date.now() >= deadlineAt) {
    return { name, status: 'skipped' };
  }
  try {
    return { name, status: 'completed', ...(await run(deadlineAt)) };
  } catch (error) {
    console.error('Scheduled backfill failed', {
      backfill: name,
      exception_name: sanitizedExceptionName(error),
      database_error_code: getPostgresErrorCode(error),
    });
    return { name, status: 'failed' };
  }
}

export async function runScheduledBackfills(params: {
  deadlineAt: number;
}): Promise<ScheduledBackfillOutcome[]> {
  let emailDomainSettled: Promise<void> = Promise.resolve();
  const runs = scheduledBackfills.map(backfill => {
    if (backfill.name === EMAIL_DOMAIN_BACKFILL) {
      const pending = runScheduledBackfill(backfill, params.deadlineAt);
      emailDomainSettled = pending.then(() => undefined);
      return pending;
    }
    if (backfill.name === BLACKLISTED_DOMAINS_BACKFILL) {
      return emailDomainSettled.then(() => runScheduledBackfill(backfill, params.deadlineAt));
    }
    return runScheduledBackfill(backfill, params.deadlineAt);
  });
  return Promise.all(runs);
}
