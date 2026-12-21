import { NextResponse } from 'next/server';

import { dispatchQueuedBouncerUsageEvents } from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/** The drainer bounds itself to a 45s budget plus one 5s delivery timeout, so it fits this limit. */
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

  const summary = await dispatchQueuedBouncerUsageEvents();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
