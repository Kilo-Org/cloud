import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { runStripeRenewalBatches } from '@/lib/kiloclaw/admin-stripe-renewal-batch';

export const maxDuration = 60;

export function GET(request: Request) {
  return runWebCron(
    request,
    'process-kiloclaw-stripe-renewals',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  return NextResponse.json(await runStripeRenewalBatches());
}
