import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { dispatchOrganizationPassBlockedNotifications } from '@/lib/kilo-pass-org/notifications';
import { runOrganizationPassIssuanceCron } from '@/lib/kilo-pass-org/service';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export function GET(request: Request) {
  return runWebCron(
    request,
    'kilo-pass-org-issuance',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )('SECURITY: Invalid organization Pass issuance authorization');
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const summary = await runOrganizationPassIssuanceCron(db);
  for (const failure of summary.failures) {
    sentryLogger('kilo-pass-org-issuance', 'error')('Agreement issuance failed', {
      agreementId: failure.agreementId,
      error: failure.message,
    });
  }
  let notifications: Awaited<ReturnType<typeof dispatchOrganizationPassBlockedNotifications>>;
  try {
    // Dispatch after issuance so newly created blocked-run deliveries are included.
    notifications = await dispatchOrganizationPassBlockedNotifications(db);
  } catch (error) {
    sentryLogger('kilo-pass-org-issuance', 'error')('Notification dispatch failed', { error });
    return NextResponse.json(
      { success: false, summary, error: 'Notification dispatch failed' },
      { status: 500 }
    );
  }
  const success = summary.failed === 0 && notifications.failed === 0;
  return NextResponse.json(
    { success, summary, notifications, timestamp: new Date().toISOString() },
    { status: success ? 200 : 500 }
  );
}
