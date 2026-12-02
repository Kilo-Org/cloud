import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { dispatchQueuedBouncerUsageEvents } from '@kilocode/web-shared/lib/bouncer/dispatch-usage-event-outbox';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

/** The drainer bounds itself to a 45s budget plus one 5s delivery timeout, so it fits this limit. */
export const maxDuration = 60;

export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(
    request,
    'dispatch-bouncer-usage-event-outbox',
    async () => {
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
    }
  );
  if (unauthorized) return unauthorized;

  const summary = await dispatchQueuedBouncerUsageEvents();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
