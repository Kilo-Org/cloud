import { NextResponse } from 'next/server';

import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { runStripeRenewalBatches } from '@/lib/kiloclaw/admin-stripe-renewal-batch';

export const maxDuration = 60;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;
  return NextResponse.json(await runStripeRenewalBatches());
}
