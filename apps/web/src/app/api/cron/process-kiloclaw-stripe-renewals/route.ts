import { NextResponse } from 'next/server';

import { isCronAuthorizationValid, readConfiguredCronSecret } from '@/lib/cron-auth';
import { runStripeRenewalBatches } from '@/lib/kiloclaw/admin-stripe-renewal-batch';

export const maxDuration = 60;

export async function GET(request: Request) {
  const cronSecret = await readConfiguredCronSecret();
  if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  return NextResponse.json(await runStripeRenewalBatches());
}
