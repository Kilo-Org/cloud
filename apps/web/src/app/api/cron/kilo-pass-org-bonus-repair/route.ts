import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { runWebCron } from '@/lib/web-cron-auth';
import { NextResponse } from 'next/server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { runOrganizationPassBonusRepairCron } from '@/lib/kilo-pass-org/bonus-repair-cron';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export function GET(request: Request) {
  return runWebCron(
    request,
    'kilo-pass-org-bonus-repair',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        sentryLogger(
          'cron',
          'warning'
        )('SECURITY: Invalid organization Pass bonus repair authorization');
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    },
    executeScheduledJob
  );
}

async function executeScheduledJob() {
  const summary = await runOrganizationPassBonusRepairCron();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
