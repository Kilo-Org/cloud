import { NextResponse } from 'next/server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import {
  collectCodeReviewOpenStock,
  collectCodeReviewOutcome,
} from '@/lib/code-reviews/telemetry/review-health-aggregate';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const [outcomeStatus, openStockStatus] = await Promise.all([
    collectCodeReviewOutcome(),
    collectCodeReviewOpenStock(),
  ]);

  return NextResponse.json({
    collectionStatus:
      outcomeStatus === 'complete' && openStockStatus === 'complete' ? 'complete' : 'failed',
  });
}
