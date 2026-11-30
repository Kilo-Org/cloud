import { NextResponse } from 'next/server';
import { CRON_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { runOrganizationPassBonusRepairCron } from '@/lib/kilo-pass-org/bonus-repair-cron';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

if (!CRON_SECRET) throw new Error('CRON_SECRET is not configured in environment variables');

export async function GET(request: Request) {
  const cronSecret = await readServerSecret('CRON_SECRET', CRON_SECRET).catch(() => '');
  if (!cronSecret || request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    sentryLogger(
      'cron',
      'warning'
    )('SECURITY: Invalid organization Pass bonus repair authorization');
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const summary = await runOrganizationPassBonusRepairCron();
  return NextResponse.json({ success: true, summary, timestamp: new Date().toISOString() });
}
