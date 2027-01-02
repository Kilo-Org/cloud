import 'server-only';

import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import { disableBitbucketCodeReviewerForIntegration } from '@/lib/code-reviews/db/code-reviews';
import { interruptCancelledReviews } from './code-review-lifecycle';
import { revokeBitbucketCodeReviewGrants } from './code-review-grant';
import { deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort } from './code-review-webhooks';

type BitbucketCodeReviewerCleanupWorkspace = {
  uuid: string;
  slug: string;
};

type BitbucketCodeReviewerIntegrationCleanupInput = {
  organizationId: string;
  integrationId: string;
  workspace?: BitbucketCodeReviewerCleanupWorkspace | null;
};

export async function cleanupBitbucketCodeReviewerForIntegration(
  input: BitbucketCodeReviewerIntegrationCleanupInput
): Promise<void> {
  const cancelledReviews = await disableBitbucketCodeReviewerForIntegration({
    organizationId: input.organizationId,
    integrationId: input.integrationId,
  });
  const reviewCancellation = interruptCancelledReviews(cancelledReviews, {
    message: CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled,
    terminalReason: 'user_cancelled',
  });
  const webhookDeletion = input.workspace
    ? deleteBitbucketCodeReviewWorkspaceWebhooksBestEffort({
        organizationId: input.organizationId,
        workspace: {
          integrationId: input.integrationId,
          workspaceUuid: input.workspace.uuid,
          workspaceSlug: input.workspace.slug,
        },
      })
    : undefined;

  // The webhook delete still acts through the grant, so the grant ends after it.
  await Promise.all([reviewCancellation, webhookDeletion]);
  await revokeBitbucketCodeReviewGrants(input.organizationId, input.integrationId);
}
