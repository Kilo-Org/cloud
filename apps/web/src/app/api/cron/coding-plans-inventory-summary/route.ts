import { captureException } from '@sentry/nextjs';
import { NextResponse } from 'next/server';

import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sendCodingPlanInventorySlackSummary } from '@/lib/coding-plans/inventory-slack-summary';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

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
