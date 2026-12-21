import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';

import { dispatchQueuedAffiliateEvents } from '@/lib/impact/affiliate-events';
import { dispatchQueuedImpactAdvocateRegistrationAttempts } from '@/lib/impact/referral';
import {
  dispatchQueuedImpactAdvocateRewardRedemptions,
  dispatchQueuedImpactConversionReports,
} from '@/lib/impact/referral-delivery';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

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
