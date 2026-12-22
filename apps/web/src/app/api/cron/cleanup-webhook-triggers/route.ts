import { NextResponse } from 'next/server';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { processWebhookTriggerCleanups } from '@/lib/webhook-agent/trigger-cleanup';

export const maxDuration = 60;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) return refusal;

  const summary = await processWebhookTriggerCleanups({ deadlineMs: Date.now() + 45_000 });
  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
