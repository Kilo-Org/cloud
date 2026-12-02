import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { dispatchQueuedAffiliateEvents } from '@/lib/impact/affiliate-events';
import { dispatchQueuedImpactAdvocateRegistrationAttempts } from '@/lib/impact/referral';
import {
  dispatchQueuedImpactAdvocateRewardRedemptions,
  dispatchQueuedImpactConversionReports,
} from '@/lib/impact/referral-delivery';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(request, 'dispatch-affiliate-events', async () => {
    const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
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
    return null;
  });
  if (unauthorized) return unauthorized;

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
