import { NextResponse } from 'next/server';

import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { dispatchWebhookTriggerDeletions } from '@/lib/webhook-agent/trigger-deletion-outbox';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export const maxDuration = 60;

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid CRON job authorization attempt: ' +
          (request.headers.get('authorization')
            ? 'Invalid authorization header'
            : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const summary = await dispatchWebhookTriggerDeletions();

  return NextResponse.json(
    {
      success: true,
      summary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
