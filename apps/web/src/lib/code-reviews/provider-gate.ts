/**
 * Closes the provider-side gate of a review that will not finish: the GitHub
 * check run or GitLab commit status that a pull request still shows.
 *
 * The caller owns the decision to stop the review. This only reports whether a
 * provider update was made. A manual review configured as dashboard-only never
 * published anything, so there is nothing to close and nothing may be created
 * now. Bitbucket has no gate this service updates.
 */

import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { updateCheckRun } from '@/lib/integrations/platforms/github/adapter';
import { setCommitStatus } from '@/lib/integrations/platforms/gitlab/adapter';
import { resolveGitLabCommitStatusRef } from '@/lib/integrations/platforms/gitlab/commit-status-ref';
import { CodeReviewPlatformSchema } from './core/schemas';
import { shouldPublishCodeReviewToProvider } from './manual-config';
import { ensureGitLabReviewInstance, resolveGitLabAccessToken } from './platform/gitlab-access';
import { resolveReviewProviderIntegration, reviewOwnerScope } from './provider-integration';

export type ReviewGateClosure = {
  /** GitHub check conclusion for a review this service stopped. */
  checkConclusion: 'cancelled' | 'timed_out';
  /** GitHub check title. */
  checkTitle: string;
  /** One sentence for the GitHub check body and the GitLab status line. */
  summary: string;
};

export async function closeReviewProviderGate(
  review: CloudAgentCodeReview,
  closure: ReviewGateClosure
): Promise<boolean> {
  if (!shouldPublishCodeReviewToProvider(review)) return false;

  const platform = CodeReviewPlatformSchema.parse(review.platform);
  if (platform === PLATFORM.BITBUCKET) return false;

  if (!review.platform_integration_id) return false;
  const owner = reviewOwnerScope(review);
  if (!owner) return false;
  const integration = await resolveReviewProviderIntegration(review, owner);
  if (!integration) return false;

  const detailsUrl = `${APP_URL}/code-reviews/${review.id}`;

  if (platform === PLATFORM.GITHUB) {
    if (!review.check_run_id || !integration.platform_installation_id) return false;
    const [repoOwner, repoName] = review.repo_full_name.split('/');
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
    await updateCheckRun(
      integration.platform_installation_id,
      repoOwner,
      repoName,
      review.check_run_id,
      {
        status: 'completed',
        conclusion: closure.checkConclusion,
        detailsUrl,
        output: { title: closure.checkTitle, summary: closure.summary },
      },
      integration.github_app_type ?? 'standard',
      integration.id,
      purpose
    );
    return true;
  }

  const instanceUrl = await ensureGitLabReviewInstance(integration, review);
  if (!instanceUrl) return false;
  const accessToken = await resolveGitLabAccessToken(
    integration,
    review.platform_project_id,
    instanceUrl
  );
  const ref = await resolveGitLabCommitStatusRef({
    accessToken,
    projectId: review.platform_project_id ?? review.repo_full_name,
    mergeRequestIid: review.pr_number,
    sha: review.head_sha,
    instanceUrl,
    fallbackRef: review.head_ref,
  });
  await setCommitStatus(
    accessToken,
    review.platform_project_id ?? review.repo_full_name,
    review.head_sha,
    'canceled',
    { targetUrl: detailsUrl, description: closure.summary, ref },
    instanceUrl
  );
  return true;
}
