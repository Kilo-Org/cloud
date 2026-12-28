import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';

import { dispatchQueuedAffiliateEvents } from '@/lib/impact/affiliate-events';
import { dispatchQueuedImpactAdvocateRegistrationAttempts } from '@/lib/impact/referral';
import {
  dispatchQueuedImpactAdvocateRewardRedemptions,
  dispatchQueuedImpactConversionReports,
} from '@/lib/impact/referral-delivery';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal);
    return refusal;
  }

  const [
    affiliateSummary,
    impactAdvocateRegistrationSummary,
    impactConversionSummary,
    impactAdvocateRewardRedemptionSummary,
  ] = await Promise.all([
    dispatchQueuedAffiliateEvents(),
    dispatchQueuedImpactAdvocateRegistrationAttempts(),
    dispatchQueuedImpactConversionReports(),
    dispatchQueuedImpactAdvocateRewardRedemptions(),
  ]);

  return NextResponse.json(
    {
      success: true,
      summary: {
        affiliateEvents: affiliateSummary,
        impactAdvocateRegistrations: impactAdvocateRegistrationSummary,
        impactConversionReports: impactConversionSummary,
        impactAdvocateRewardRedemptions: impactAdvocateRewardRedemptionSummary,
      },
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
