import { NextResponse } from 'next/server';

import { dispatchQueuedBotIdentityLinkPurges } from '@/lib/bot/identity-purge-outbox';
import { dispatchQueuedKFactoryOrganizationErasures } from '@/lib/kfactory/organization-erasure';
import { dispatchQueuedInviteEmails } from '@/lib/organizations/dispatch-invite-email-outbox';
import { dispatchQueuedWebhookTriggerErasures } from '@/lib/user/webhook-trigger-erasure';
import { cronAuthorizationRefusal, logCronAuthorizationRefusal } from '@/lib/cron-auth';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';

export async function GET(request: Request) {
  const refusal = await cronAuthorizationRefusal(request);
  if (refusal) {
    logCronAuthorizationRefusal(request, refusal);
    return refusal;
  }

  const [inviteResult, botIdentityResult, webhookTriggerResult, kfactoryOrgResult] =
    await Promise.allSettled([
      dispatchQueuedInviteEmails(),
      dispatchQueuedBotIdentityLinkPurges(),
      dispatchQueuedWebhookTriggerErasures(),
      dispatchQueuedKFactoryOrganizationErasures(),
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
  if (kfactoryOrgResult.status === 'rejected') {
    failures.push('kfactory_organization_erasure_outbox');
    failureDetails.kfactory_organization_erasure_outbox =
      kfactoryOrgResult.reason instanceof Error
        ? kfactoryOrgResult.reason.message
        : String(kfactoryOrgResult.reason);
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
      kfactoryOrganizationErasureSummary:
        kfactoryOrgResult.status === 'fulfilled' ? kfactoryOrgResult.value : null,
      failed: failures,
      timestamp: new Date().toISOString(),
    },
    { status: failures.length === 0 ? 200 : 500 }
  );
}
