import { NextResponse } from 'next/server';
import { captureException } from '@sentry/nextjs';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
  sanitizedExceptionName,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { drainBitbucketAutoEnrollOrphans } from '@/lib/integrations/platforms/bitbucket/auto-enroll-orphans';

export const maxDuration = 300;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  const run = createScheduledJobRun({
    jobName: 'web.git_forge_grants_backfill',
    environment: process.env.VERCEL_TARGET_ENV ?? process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });
  // Orphan cleanup from the page-load enrollment runs here: a minted grant whose bind or
  // retirement failed must never wait for another page load.
  try {
    const summary = await drainBitbucketAutoEnrollOrphans(Date.now() + 30_000);
    emitScheduledJobEvent(buildScheduledJobSuccessEvent(run, summary));
    return NextResponse.json(summary, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    const exceptionName = sanitizedExceptionName(error);
    const sanitizedError = new Error('Bitbucket auto-enroll orphan drain failed');
    sanitizedError.name = exceptionName;
    captureException(sanitizedError, {
      tags: {
        endpoint: 'cron/git-forge-grants-backfill',
        exception_name: exceptionName,
      },
      extra: {
        job_name: run.jobName,
        run_id: run.runId,
      },
    });
    return NextResponse.json(
      { error: 'Bitbucket auto-enroll orphan drain failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
