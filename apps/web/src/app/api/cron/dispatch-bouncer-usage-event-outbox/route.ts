import { NextResponse } from 'next/server';

import { dispatchQueuedBouncerUsageEvents } from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';

/** The drainer bounds itself to a 45s budget plus one 5s delivery timeout, so it fits this limit. */
export const maxDuration = 60;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal);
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
