import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import {
  collectCodeReviewOpenStock,
  collectCodeReviewOutcome,
} from '@/lib/code-reviews/telemetry/review-health-aggregate';

export function GET(request: Request) {
  return runWebCron(
    request,
    'code-review-outcome-aggregate',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (
        !cronSecret ||
        !isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)
      ) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const outcomeStatus = await collectCodeReviewOutcome();
  const openStockStatus = await collectCodeReviewOpenStock();

  const complete = outcomeStatus === 'complete' && openStockStatus === 'complete';
  return NextResponse.json(
    { collectionStatus: complete ? 'complete' : 'failed' },
    { status: complete ? 200 : 500 }
  );
}
