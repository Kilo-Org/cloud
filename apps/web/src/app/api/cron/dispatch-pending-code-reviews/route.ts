import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { dispatchPendingCodeReviewOwners } from '@/lib/code-reviews/dispatch/dispatch-pending-code-review-owners';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export function GET(request: Request) {
  return runWebCron(
    request,
    'dispatch-pending-code-reviews',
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

  const summary = await dispatchPendingCodeReviewOwners();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
