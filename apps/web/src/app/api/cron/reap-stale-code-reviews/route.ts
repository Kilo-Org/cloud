import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { reapStaleCodeReviews } from '@/lib/code-reviews/reap-stale-reviews';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/**
 * A batch walks up to REAP_DEFAULT_BATCH_SIZE rows sequentially, each with a
 * potential provider call. Backlog rows in particular reference suspended or
 * uninstalled integrations whose calls fail slowly, so the default budget is
 * not enough. Matches the other batch crons in this directory.
 */
export const maxDuration = 300;

export function GET(request: Request) {
  return runWebCron(
    request,
    'reap-stale-code-reviews',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      const authHeader = request.headers.get('authorization');
      if (!isCronAuthorizationValid(authHeader, cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )(
          'SECURITY: Invalid CRON job authorization attempt: ' +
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
  const summary = await reapStaleCodeReviews();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
