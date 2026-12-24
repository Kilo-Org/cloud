import { NextResponse } from 'next/server';

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { dispatchQueuedWebhookTriggerCleanups } from '@/lib/webhook-agent/trigger-cleanup-outbox';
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

  const [inviteResult, botIdentityResult, webhookTriggerCleanupResult] = await Promise.allSettled([
    dispatchQueuedInviteEmails(),
    dispatchQueuedBotIdentityLinkPurges(),
    dispatchQueuedWebhookTriggerCleanups(),
  ]);
  const failures: string[] = [];
  if (inviteResult.status === 'rejected') failures.push('invite_email_outbox');
  if (botIdentityResult.status === 'rejected') failures.push('bot_identity_link_purge_outbox');
  if (webhookTriggerCleanupResult.status === 'rejected') {
    failures.push('webhook_trigger_cleanup_outbox');
  }
  if (failures.length > 0) {
    sentryLogger('cron', 'error')('Cron outbox drain failed: ' + failures.join(', '));
  }

  return NextResponse.json(
    {
      success: failures.length === 0,
      summary: inviteResult.status === 'fulfilled' ? inviteResult.value : null,
      botIdentityPurgeSummary:
        botIdentityResult.status === 'fulfilled' ? botIdentityResult.value : null,
      webhookTriggerCleanupSummary:
        webhookTriggerCleanupResult.status === 'fulfilled'
          ? webhookTriggerCleanupResult.value
          : null,
      failed: failures,
      timestamp: new Date().toISOString(),
    },
    { status: failures.length === 0 ? 200 : 500 }
  );
}
