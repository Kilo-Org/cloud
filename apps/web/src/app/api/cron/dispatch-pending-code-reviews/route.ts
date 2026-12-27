import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';

import { dispatchPendingCodeReviewOwners } from '@/lib/code-reviews/dispatch/dispatch-pending-code-review-owners';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal);
    return refusal;
  }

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
