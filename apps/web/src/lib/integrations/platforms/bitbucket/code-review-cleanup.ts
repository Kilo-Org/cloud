import 'server-only';

import { and, eq } from 'drizzle-orm';
import {
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM,
  parseBitbucketWorkspaceWorkflowGrantMetadata,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { platform_integrations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import {
  disableBitbucketCodeReviewerForIntegration,
  type CancelledReviewRow,
} from '@/lib/code-reviews/db/code-reviews';
import { retireBitbucketWorkspaceAccessTokenGrant } from '../git-forge-grants';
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
          'Bitbucket Code Reviewer disabled',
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

/**
 * Best-effort cleanup of every Bitbucket Code Reviewer surface an organization
 * owns before the organization is soft-deleted. Failures never block deletion;
 * the soft-delete transaction revokes any binding that remains.
 */
export async function cleanupBitbucketCodeReviewerForOrganization(input: {
  organizationId: string;
}): Promise<void> {
  try {
    const integrations = await db
      .select({
        id: platform_integrations.id,
        integrationType: platform_integrations.integration_type,
        workspaceUuid: platform_integrations.platform_account_id,
        workspaceSlug: platform_integrations.platform_account_login,
        metadata: platform_integrations.metadata,
      })
      .from(platform_integrations)
      .where(
        and(
          eq(platform_integrations.owned_by_organization_id, input.organizationId),
          eq(platform_integrations.platform, BITBUCKET_WORKSPACE_ACCESS_TOKEN_PLATFORM)
        )
      );

    await Promise.allSettled(
      integrations.map(async integration => {
        const workspace =
          integration.integrationType === BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE &&
          integration.workspaceUuid &&
          integration.workspaceSlug
            ? {
                uuid: integration.workspaceUuid,
                slug: integration.workspaceSlug,
              }
            : null;
        try {
          await cleanupBitbucketCodeReviewerForIntegration({
            organizationId: input.organizationId,
            integrationId: integration.id,
            workspace,
          });
        } catch {
          try {
            await revokeBitbucketCodeReviewGrants(input.organizationId, integration.id);
          } catch {
            // Best effort: the soft-delete transaction still revokes local bindings.
          }
        }

        if (integration.integrationType !== BITBUCKET_WORKSPACE_ACCESS_TOKEN_INTEGRATION_TYPE) {
          return;
        }
        const { workflowGrantId } = parseBitbucketWorkspaceWorkflowGrantMetadata(
          integration.metadata
        );
        if (!workflowGrantId) return;
        try {
          await retireBitbucketWorkspaceAccessTokenGrant(workflowGrantId, input.organizationId);
        } catch {
          // Best effort: the organization's deletion must not depend on UTS.
        }
      })
    );
  } catch {
    // Best effort: deletion must never be blocked by cleanup discovery failures.
  }
}
