import { NextResponse } from 'next/server';

import { isCronAuthorizationValid, readConfiguredCronSecret } from '@/lib/cron-auth';
import { dispatchEnterpriseRecommendationsDigests } from '@/lib/organizations/recommendations-digest';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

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

  const summary = await dispatchEnterpriseRecommendationsDigests();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
