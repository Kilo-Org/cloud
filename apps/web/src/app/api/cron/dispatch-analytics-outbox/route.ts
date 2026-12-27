import { NextResponse } from 'next/server';

import { dispatchQueuedAnalyticsEvents } from '@/lib/analytics-outbox/dispatch';
import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal);
    return refusal;
  }

  const summary = await dispatchQueuedAnalyticsEvents();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
