import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import { asc, lte } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  processLocalExpirations,
  processOrganizationExpirations,
  processOrganizationExpirationsBatch,
  processUserExpirationsBatch,
} from '@kilocode/web-shared/lib/creditExpiration';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';

const BATCH_SIZE = 100;
const MAX_BATCHES_PER_RUN = 2;

export const maxDuration = 300;

async function expireBatch(
  table: typeof kilocode_users | typeof organizations,
  cutoffDate: string,
  now: Date,
  errorKey: 'kilo_user_id' | 'organization_id',
  processBatch: typeof processUserExpirationsBatch,
  processSingle: typeof processLocalExpirations
) {
  const rows = await db
    .select({
      id: table.id,
      microdollars_used: table.microdollars_used,
      total_microdollars_acquired: table.total_microdollars_acquired,
      next_credit_expiration_at: table.next_credit_expiration_at,
    })
    .from(table)
    .where(lte(table.next_credit_expiration_at, cutoffDate))
    .orderBy(asc(table.next_credit_expiration_at), asc(table.id))
    .limit(BATCH_SIZE + 1);
  const owners = rows.slice(0, BATCH_SIZE);
  if (owners.length === 0) return { processed: 0, failed: 0, hasMore: false };
  const result = { processed: 0, failed: 0, hasMore: rows.length > BATCH_SIZE };
  try {
    await processBatch(owners, now);
    result.processed = owners.length;
  } catch (batchError) {
    captureException(batchError, { tags: { source: 'expire_credits_cron' } });
    for (const owner of owners) {
      try {
        await processSingle(owner.id, now);
        result.processed++;
      } catch (error) {
        result.failed++;
        captureException(error, {
          tags: { source: 'expire_credits_cron' },
          extra: { [errorKey]: owner.id },
        });
      }
    }
  }
  return result;
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.expire_credits',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const now = new Date();
    const cutoffDate = now.toISOString();
    let usersProcessed = 0;
    let organizationsProcessed = 0;
    let usersFailed = 0;
    let organizationsFailed = 0;
    let batchesRun = 0;
    let hasMoreUsers = true;
    let hasMoreOrganizations = true;
    for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
      if (hasMoreUsers) {
        const users = await expireBatch(
          kilocode_users,
          cutoffDate,
          now,
          'kilo_user_id',
          processUserExpirationsBatch,
          processLocalExpirations
        );
        usersProcessed += users.processed;
        usersFailed += users.failed;
        hasMoreUsers = users.hasMore;
      }

      if (hasMoreOrganizations) {
        const orgs = await expireBatch(
          organizations,
          cutoffDate,
          now,
          'organization_id',
          processOrganizationExpirationsBatch,
          processOrganizationExpirations
        );
        organizationsProcessed += orgs.processed;
        organizationsFailed += orgs.failed;
        hasMoreOrganizations = orgs.hasMore;
      }

      batchesRun++;
      if (!hasMoreUsers && !hasMoreOrganizations) break;
    }

    const result = {
      usersProcessed,
      usersFailed,
      organizationsProcessed,
      organizationsFailed,
      batchSize: BATCH_SIZE,
      batchesRun,
      hasMore: hasMoreUsers || hasMoreOrganizations,
      cutoffDate,
    };
    if (usersFailed > 0 || organizationsFailed > 0) {
      emitScheduledJobEvent(
        buildScheduledJobFailureEvent(
          run,
          new Error(
            `${usersFailed} user and ${organizationsFailed} organization expirations failed`
          )
        )
      );
      return NextResponse.json(result, { status: 500 });
    }
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, result));
    return NextResponse.json(result);
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
