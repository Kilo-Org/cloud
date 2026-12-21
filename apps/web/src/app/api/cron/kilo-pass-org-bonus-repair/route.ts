import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { NextResponse } from 'next/server';
import { runOrganizationPassBonusRepairCron } from '@/lib/kilo-pass-org/bonus-repair-cron';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )('SECURITY: Invalid organization Pass bonus repair authorization');
    }
    return refusal;
  }
  const summary = await runOrganizationPassBonusRepairCron();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
