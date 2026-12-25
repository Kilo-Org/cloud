import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { bot_requests, slack_bot_requests } from '@kilocode/db/schema';
import { asc, inArray, lt } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';

const RETENTION_DAYS = 90;
const BATCH_SIZE = 2_500;
const MAX_BATCHES_PER_RUN = 10;

export const maxDuration = 300;

type BatchResult = {
  deletedCount: number;
  hasMore: boolean;
};

async function deleteExpiredBotRequestsBatch(cutoffDate: string): Promise<BatchResult> {
  const expiredRows = await db
    .select({ id: bot_requests.id })
    .from(bot_requests)
    .where(lt(bot_requests.created_at, cutoffDate))
    .orderBy(asc(bot_requests.created_at))
    .limit(BATCH_SIZE + 1);

  const batchIds = expiredRows.slice(0, BATCH_SIZE).map(row => row.id);
  const result =
    batchIds.length > 0
      ? await db.delete(bot_requests).where(inArray(bot_requests.id, batchIds))
      : null;

  return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
}

async function deleteExpiredSlackBotRequestsBatch(cutoffDate: string): Promise<BatchResult> {
  const expiredRows = await db
    .select({ id: slack_bot_requests.id })
    .from(slack_bot_requests)
    .where(lt(slack_bot_requests.created_at, cutoffDate))
    .orderBy(asc(slack_bot_requests.created_at))
    .limit(BATCH_SIZE + 1);

  const batchIds = expiredRows.slice(0, BATCH_SIZE).map(row => row.id);
  const result =
    batchIds.length > 0
      ? await db.delete(slack_bot_requests).where(inArray(slack_bot_requests.id, batchIds))
      : null;

  return { deletedCount: result?.rowCount ?? 0, hasMore: expiredRows.length > BATCH_SIZE };
}

async function drainExpiredRows(
  cutoffDate: string,
  deleteBatch: (cutoffDate: string) => Promise<BatchResult>
): Promise<{ deletedCount: number; hasMore: boolean; batchesRun: number }> {
  let deletedCount = 0;
  let hasMore = false;
  let batchesRun = 0;

  for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch++) {
    const result = await deleteBatch(cutoffDate);
    deletedCount += result.deletedCount;
    hasMore = result.hasMore;
    batchesRun++;

    if (!hasMore || result.deletedCount === 0) {
      break;
    }
  }

  return { deletedCount, hasMore, batchesRun };
}

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_bot_requests',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const cutoffDate = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1_000).toISOString();

    const botRequestsResult = await drainExpiredRows(cutoffDate, deleteExpiredBotRequestsBatch);
    const slackBotRequestsResult = await drainExpiredRows(
      cutoffDate,
      deleteExpiredSlackBotRequestsBatch
    );

    const deletedBotRequestsCount = botRequestsResult.deletedCount;
    const deletedSlackBotRequestsCount = slackBotRequestsResult.deletedCount;
    const deletedCount = deletedBotRequestsCount + deletedSlackBotRequestsCount;
    const hasMore = botRequestsResult.hasMore || slackBotRequestsResult.hasMore;
    const batchesRun = botRequestsResult.batchesRun + slackBotRequestsResult.batchesRun;

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_bot_requests_count: deletedBotRequestsCount,
        deleted_slack_bot_requests_count: deletedSlackBotRequestsCount,
        deleted_count: deletedCount,
        batch_size: BATCH_SIZE,
        batches_run: batchesRun,
        has_more: hasMore,
      })
    );

    return NextResponse.json({
      deletedCount,
      deletedBotRequestsCount,
      deletedSlackBotRequestsCount,
      batchSize: BATCH_SIZE,
      batchesRun,
      hasMore,
      cutoffDate,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
