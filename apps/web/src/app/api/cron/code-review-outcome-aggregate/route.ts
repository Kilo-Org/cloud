import { NextResponse } from 'next/server';
import { CRON_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import {
  collectCodeReviewOpenStock,
  collectCodeReviewOutcome,
} from '@/lib/code-reviews/telemetry/review-health-aggregate';

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET', CRON_SECRET).catch(() => '');
  if (!cronSecret || !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const outcomeStatus = await collectCodeReviewOutcome();
  const openStockStatus = await collectCodeReviewOpenStock();

  return NextResponse.json({
    collectionStatus:
      outcomeStatus === 'complete' && openStockStatus === 'complete' ? 'complete' : 'failed',
  });
}
