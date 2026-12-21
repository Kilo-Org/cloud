import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { runCodingPlanBillingLifecycleCron } from '@/lib/coding-plans/billing-lifecycle-cron';

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid coding-plans-billing CRON authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const summary = await runCodingPlanBillingLifecycleCron(db);

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
