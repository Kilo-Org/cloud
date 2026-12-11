import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { dispatchMaintenanceNotices } from '@/lib/maintenance-notices';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 300;

/**
 * Sends maintenance notices whose lead time has opened, cancellation emails for
 * noticed windows that were cancelled, and marks ended windows completed. Each
 * (window, organization, recipient, kind) send is claimed in
 * `maintenance_window_notifications`, so overlapping or retried ticks never
 * email the same recipient twice.
 */
export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
  const authHeader = request.headers.get('authorization');
  if (!isCronAuthorizationValid(authHeader, cronSecret)) {
    sentryLogger(
      'cron',
      'warning'
    )(
      'SECURITY: Invalid maintenance-notices CRON authorization attempt: ' +
        (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
    );
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const summary = await dispatchMaintenanceNotices(new Date());

  sentryLogger('cron', 'info')('Maintenance notice sweep completed', { ...summary });

  return NextResponse.json({
    success: true,
    summary,
    timestamp: new Date().toISOString(),
  });
}
