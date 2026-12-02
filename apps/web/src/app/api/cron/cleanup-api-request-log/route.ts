import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { api_request_log_2 } from '@kilocode/db/schema';
import { asc, inArray, lt } from 'drizzle-orm';
import { deleteExpiredRequestLoggingOptIns } from '@kilocode/web-shared/lib/ai-gateway/request-logging-opt-ins';

const RETENTION_DAYS = 30;
const BATCH_SIZE = 10_000;

function getDaysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

export function GET(request: Request) {
  return runWebCron(
    request,
    'cleanup-api-request-log',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const run = createScheduledJobRun({
    jobName: 'web.cleanup_api_request_log',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    // The R2 bucket lifecycle rule expires the underlying log objects independently of this job.
    const cutoffDate = getDaysAgo(RETENTION_DAYS).toISOString();
    const expiredRows = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(lt(api_request_log_2.created_at, cutoffDate))
      .orderBy(asc(api_request_log_2.created_at))
      .limit(BATCH_SIZE + 1);

    const batchIds = expiredRows.slice(0, BATCH_SIZE).map(row => row.id);
    const result =
      batchIds.length > 0
        ? await db.delete(api_request_log_2).where(inArray(api_request_log_2.id, batchIds))
        : null;

    const deletedOptInCount = await deleteExpiredRequestLoggingOptIns();
    const deletedApiRequestLogCount = result?.rowCount ?? 0;
    const hasMore = expiredRows.length > BATCH_SIZE;
    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        deleted_api_request_log_count: deletedApiRequestLogCount,
        deleted_request_logging_opt_in_count: deletedOptInCount,
        deleted_count: deletedApiRequestLogCount,
        batch_size: BATCH_SIZE,
        has_more: hasMore,
      })
    );

    return NextResponse.json({
      deletedCount: deletedApiRequestLogCount,
      deletedOptInCount,
      batchSize: BATCH_SIZE,
      hasMore,
      cutoffDate,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
