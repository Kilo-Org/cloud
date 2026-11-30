import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  sanitizedExceptionName,
  type ScheduledJobMetadata,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import type { BackfillBatchResult } from '@/lib/backfills/batch';
import {
  backfillOrganizationNumericIdBatch,
  backfillUserNumericIdBatch,
} from '@/lib/backfills/numeric-ids';
import { getPostgresErrorCode } from '@/lib/db-errors';

export const maxDuration = 420;

/** Every statement is capped at this deadline, so the rest of `maxDuration` is left to report. */
const WORK_BUDGET_MS = 300_000;

const backfills: {
  name: string;
  run: (params: { deadlineAt: number }) => Promise<BackfillBatchResult>;
}[] = [
  { name: 'organization_numeric_id', run: backfillOrganizationNumericIdBatch },
  { name: 'user_numeric_id', run: backfillUserNumericIdBatch },
];

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const run = createScheduledJobRun({
    jobName: 'web.backfill_numeric_ids',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });
  const deadlineAt = Date.now() + WORK_BUDGET_MS;

  const metadata: ScheduledJobMetadata = {};
  const failed: string[] = [];
  for (const { name, run: runBackfill } of backfills) {
    try {
      const result = await runBackfill({ deadlineAt });
      metadata[`${name}_processed_count`] = result.processed;
      metadata[`${name}_remaining`] = result.remaining;
    } catch (error) {
      console.error('Numeric id backfill failed', {
        backfill: name,
        exception_name: sanitizedExceptionName(error),
        database_error_code: getPostgresErrorCode(error),
      });
      failed.push(name);
    }
  }
  metadata.failed_count = failed.length;

  if (failed.length > 0) {
    metadata.failed_backfills = failed.join(',');
    emitScheduledJobEvent(
      buildScheduledJobFailureEvent({
        context: run,
        jobName: run.jobName,
        environment: run.environment,
        metadata,
        error: new Error('One or more numeric id backfills failed'),
      })
    );
    return NextResponse.json({ ...metadata }, { status: 500 });
  }

  emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, metadata));
  return NextResponse.json({ ...metadata });
}
