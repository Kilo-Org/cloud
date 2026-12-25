import 'server-only';

import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import {
  disableBitbucketCodeReviewerForIntegration,
  type CancelledReviewRow,
} from '@/lib/code-reviews/db/code-reviews';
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

async function interruptDisabledBitbucketReviews(
  cancelledReviews: CancelledReviewRow[]
): Promise<void> {
  await Promise.allSettled(
    cancelledReviews
      .filter(review => review.prevStatus === 'queued' || review.prevStatus === 'running')
      .map(review =>
        codeReviewWorkerClient.cancelReview(
          review.id,
          CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketReviewerDisabled,
          review.latestActiveAttemptId ?? undefined,
          'user_cancelled'
        )
      )
  );
}

export async function cleanupBitbucketCodeReviewerForIntegration(
  input: BitbucketCodeReviewerIntegrationCleanupInput
): Promise<void> {
  const cancelledReviews = await disableBitbucketCodeReviewerForIntegration({
    organizationId: input.organizationId,
    integrationId: input.integrationId,
  });
  const reviewCancellation = interruptDisabledBitbucketReviews(cancelledReviews);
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
