import { NextResponse } from 'next/server';

import { dispatchQueuedDeviceSessionRealtimeCloses } from '@/lib/auth/dispatch-device-session-realtime-closes';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/** The drainer bounds itself to a 45s budget plus one 5s delivery timeout, so it fits this limit. */
export const maxDuration = 60;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid CRON job authorization attempt: ' +
          (request.headers.get('authorization')
            ? 'Invalid authorization header'
            : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const summary = await dispatchQueuedDeviceSessionRealtimeCloses();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
