import { isCronAuthorizationValid } from '@/lib/cron-auth';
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
const BATCH_SIZE = 50_000;

function getDaysAgo(days: number) {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const run = createScheduledJobRun({
    jobName: 'web.cleanup_api_request_log',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const cutoffDate = getDaysAgo(RETENTION_DAYS).toISOString();
    const expired = lt(api_request_log_2.created_at, cutoffDate);
    const result = await db
      .delete(api_request_log_2)
      .where(
        inArray(
          api_request_log_2.id,
          db
            .select({ id: api_request_log_2.id })
            .from(api_request_log_2)
            .where(expired)
            .orderBy(asc(api_request_log_2.created_at))
            .limit(BATCH_SIZE)
        )
      );
    const [remaining] = await db
      .select({ id: api_request_log_2.id })
      .from(api_request_log_2)
      .where(expired)
      .limit(1);

    const deletedOptInCount = await deleteExpiredRequestLoggingOptIns();
    const deletedApiRequestLogCount = result.rowCount ?? 0;
    const hasMore = remaining !== undefined;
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
