import { NextResponse } from 'next/server';

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { dispatchQueuedWebhookTriggerErasures } from '@/lib/user/webhook-trigger-erasure';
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

  const [inviteResult, botIdentityResult, webhookTriggerResult] = await Promise.allSettled([
    dispatchQueuedInviteEmails(),
    dispatchQueuedBotIdentityLinkPurges(),
    dispatchQueuedWebhookTriggerErasures(),
  ]);
  const failures: string[] = [];
  const failureDetails: Record<string, string> = {};
  if (inviteResult.status === 'rejected') {
    failures.push('invite_email_outbox');
    failureDetails.invite_email_outbox =
      inviteResult.reason instanceof Error
        ? inviteResult.reason.message
        : String(inviteResult.reason);
  }
  if (botIdentityResult.status === 'rejected') {
    failures.push('bot_identity_link_purge_outbox');
    failureDetails.bot_identity_link_purge_outbox =
      botIdentityResult.reason instanceof Error
        ? botIdentityResult.reason.message
        : String(botIdentityResult.reason);
  }
  if (webhookTriggerResult.status === 'rejected') {
    failures.push('webhook_trigger_erasure_outbox');
    failureDetails.webhook_trigger_erasure_outbox =
      webhookTriggerResult.reason instanceof Error
        ? webhookTriggerResult.reason.message
        : String(webhookTriggerResult.reason);
  }
  if (failures.length > 0) {
    sentryLogger('cron', 'error')('Cron outbox drain failed: ' + failures.join(', '), {
      failures: failureDetails,
    });
  }

  return NextResponse.json(
    {
      success: failures.length === 0,
      summary: inviteResult.status === 'fulfilled' ? inviteResult.value : null,
      botIdentityPurgeSummary:
        botIdentityResult.status === 'fulfilled' ? botIdentityResult.value : null,
      webhookTriggerErasureSummary:
        webhookTriggerResult.status === 'fulfilled' ? webhookTriggerResult.value : null,
      failed: failures,
      timestamp: new Date().toISOString(),
    },
    { status: failures.length === 0 ? 200 : 500 }
  );
}
