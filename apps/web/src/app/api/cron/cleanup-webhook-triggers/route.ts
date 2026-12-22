import { NextResponse } from 'next/server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { processWebhookTriggerCleanups } from '@/lib/webhook-agent/trigger-cleanup';

export const maxDuration = 60;

export async function GET(request: Request) {
  const routeStartedAt = Date.now();
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const summary = await processWebhookTriggerCleanups({
    deadlineMs: routeStartedAt + 45_000,
  });
  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
