import { NextResponse } from 'next/server';
import { readConfiguredCronSecret } from '@/lib/cron-auth';
import { runOrganizationPassBonusRepairCron } from '@/lib/kilo-pass-org/bonus-repair-cron';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const cronSecret = await readConfiguredCronSecret();
  if (request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    sentryLogger(
      'cron',
      'warning'
    )('SECURITY: Invalid organization Pass bonus repair authorization');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const summary = await runOrganizationPassBonusRepairCron();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
