import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { runUserDeletionWorker } from '@/lib/user/deletion-queue/deletion-worker';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 60;

export function GET(request: Request) {
  return runWebCron(
    request,
    'process-user-deletions',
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
  const result = await runUserDeletionWorker();
  return NextResponse.json(
    {
      success: result.outcome === 'success',
      outcome: result.outcome,
      processed: result.processed,
    },
    { status: result.outcome === 'success' ? 200 : 500 }
  );
}
