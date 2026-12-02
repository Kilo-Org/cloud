import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { runCodingPlanBillingLifecycleCron } from '@/lib/coding-plans/billing-lifecycle-cron';

export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(request, 'coding-plans-billing', async () => {
    const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
    const authHeader = request.headers.get('authorization');
    if (!isCronAuthorizationValid(authHeader, cronSecret)) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid coding-plans-billing CRON authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return null;
  });
  if (unauthorized) return unauthorized;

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
