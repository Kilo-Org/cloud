import { NextResponse } from 'next/server';

import { readConfiguredCronSecret } from '@/lib/cron-auth';
import { dispatchPendingCodeReviewOwners } from '@/lib/code-reviews/dispatch/dispatch-pending-code-review-owners';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const cronSecret = await readConfiguredCronSecret();
  const authHeader = request.headers.get('authorization');
  const expectedAuth = `Bearer ${cronSecret}`;
  if (authHeader !== expectedAuth) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid CRON job authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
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
