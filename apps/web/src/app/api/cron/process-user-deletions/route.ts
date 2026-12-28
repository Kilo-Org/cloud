import { NextResponse } from 'next/server';

import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { runUserDeletionWorker } from '@/lib/user/deletion-queue/deletion-worker';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 60;

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid CRON job authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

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
