import { NextResponse } from 'next/server';

import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { isCronAuthorizationValid, readConfiguredCronSecret } from '@/lib/cron-auth';
import { dispatchStoreCreditWebTipEmails } from '@/lib/credits/store-credit-email';

export const maxDuration = 300;

export async function GET(request: Request) {
  const cronSecret = await readConfiguredCronSecret();
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid CRON job authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const summary = await dispatchStoreCreditWebTipEmails();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
