import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import {
  buildScheduledJobFailureEvent,
  buildScheduledJobSuccessEvent,
  createScheduledJobRun,
  emitScheduledJobEvent,
} from '@kilocode/worker-utils/scheduled-job-observability';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import {
  recoverMissedReviews,
  RECOVER_MISSED_REVIEWS_LOOKBACK_HOURS,
  RECOVER_MISSED_REVIEWS_PR_LIMIT,
  RECOVER_MISSED_REVIEWS_REPO_LIMIT,
  RECOVER_MISSED_REVIEWS_START_LIMIT,
} from '@/lib/code-reviews/recover-missed-reviews';

export const maxDuration = 300;

export function GET(request: Request) {
  return runWebCron(
    request,
    'recover-code-reviews',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!cronSecret || !isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'Refused recover-code-reviews cron request: ' +
            (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
        );
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const run = createScheduledJobRun({
    jobName: 'web.recover_missed_reviews',
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV,
  });

  try {
    const summary = await recoverMissedReviews();

    emitScheduledJobEvent(
      buildScheduledJobSuccessEvent(run, {
        repositories_considered: summary.repositoriesConsidered,
        unavailable_integrations: summary.integrationsUnavailable,
        pull_requests_considered: summary.pullRequestsConsidered,
        reviews_started: summary.reviewsStarted,
        reviews_retried: summary.reviewsRetried,
        retries_exhausted: summary.retriesExhausted,
        skipped_retry_refused: summary.skippedRetryRefused,
        skipped_existing: summary.skippedExisting,
        skipped_active_review: summary.skippedActiveReview,
        unaddressable_repositories: summary.unaddressableRepositories,
        skipped_stale: summary.skippedStale,
        skipped_draft: summary.skippedDraft,
        skipped_without_owner: summary.skippedWithoutOwner,
        skipped_start_limit: summary.skippedStartLimit,
        refused_by_handler: summary.refusedByHandler,
        provider_failures: summary.providerFailures,
      })
    );

    return NextResponse.json({
      ...summary,
      repositorySlice: RECOVER_MISSED_REVIEWS_REPO_LIMIT,
      pullRequestLimit: RECOVER_MISSED_REVIEWS_PR_LIMIT,
      ageLimitHours: RECOVER_MISSED_REVIEWS_LOOKBACK_HOURS,
      startLimit: RECOVER_MISSED_REVIEWS_START_LIMIT,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    emitScheduledJobEvent(buildScheduledJobFailureEvent(run, error));
    throw error;
  }
}
