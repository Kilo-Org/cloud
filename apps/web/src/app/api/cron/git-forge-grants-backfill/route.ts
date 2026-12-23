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
import { backfillGitLabForgeGrants } from '@/lib/integrations/platforms/gitlab/forge-grant-backfill';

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
    const bitbucket = await drainBitbucketAutoEnrollOrphans(Date.now() + 30_000);
    const gitlab = await backfillGitLabForgeGrants(Date.now() + 60_000);
    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        ...bitbucket,
        gitlab_enabled: gitlab.enabled,
        gitlab_scanned: gitlab.scanned,
        gitlab_enrolled: gitlab.enrolled,
        gitlab_skipped: gitlab.skipped,
        gitlab_unavailable: gitlab.unavailable,
      })
    );
    return NextResponse.json(
      { ...bitbucket, gitlab },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    const exceptionName = sanitizedExceptionName(error);
    const sanitizedError = new Error('Git forge grants backfill failed');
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
      { error: 'Git forge grants backfill failed' },
      { status: 500, headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
