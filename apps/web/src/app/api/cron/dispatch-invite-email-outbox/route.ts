import { NextResponse } from 'next/server';

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { cronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const authHeader = request.headers.get('authorization');
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    if (refusal.status === 401) {
      sentryLogger(
        'cron',
        'warning'
      )(
        'SECURITY: Invalid CRON job authorization attempt: ' +
          (authHeader ? 'Invalid authorization header' : 'Missing authorization header')
      );
    }
    return refusal;
  }

  const [summary, botIdentityPurgeSummary] = await Promise.all([
    dispatchQueuedInviteEmails(),
    dispatchQueuedBotIdentityLinkPurges(),
  ]);

  return NextResponse.json(
    {
      success: true,
      summary,
      botIdentityPurgeSummary,
      timestamp: new Date().toISOString(),
    },
    { status: 200 }
  );
}
