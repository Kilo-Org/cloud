import { NextResponse } from 'next/server';

import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { dispatchStoreCreditWebTipEmails } from '@/lib/credits/store-credit-email';

export const maxDuration = 300;

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid CRON job authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const summary = await dispatchStoreCreditWebTipEmails();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
