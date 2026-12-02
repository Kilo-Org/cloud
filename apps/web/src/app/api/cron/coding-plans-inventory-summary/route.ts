import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';

import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { isCronAuthorizationValid } from '@/lib/cron-auth';
import { authorizeWebCron } from '@/lib/web-cron-auth';
import { sendCodingPlanInventorySlackSummary } from '@/lib/coding-plans/inventory-slack-summary';

export async function GET(request: Request) {
  const unauthorized = await authorizeWebCron(
    request,
    'coding-plans-inventory-summary',
    async () => {
      const cronSecret = await readServerSecret('CRON_SECRET').catch(() => '');
      if (!isCronAuthorizationValid(request.headers.get('authorization'), cronSecret)) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      return null;
    }
  );
  if (unauthorized) return unauthorized;

  try {
    const totals = await sendCodingPlanInventorySlackSummary();
    console.info('[cron/coding-plans-inventory-summary] sent', totals);

    return NextResponse.json({
      success: true,
      totals,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[cron/coding-plans-inventory-summary] failed', {
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    captureException(error, {
      tags: { endpoint: 'cron/coding-plans-inventory-summary' },
    });

    return NextResponse.json(
      { success: false, error: 'Failed to send Coding Plans inventory summary' },
      { status: 500 }
    );
  }
}
