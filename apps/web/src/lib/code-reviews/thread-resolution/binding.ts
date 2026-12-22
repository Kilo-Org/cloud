/**
 * Dispatch-time binding for fixed-thread resolution.
 *
 * Runs for an automatic follow-up review, or for a manual review that publishes
 * to a GitHub pull request, when the owner opted in and the repository selection
 * and branch exclusions still allow the review. It reads the provider through
 * the review's own integration credential, keeps a bounded shortlist of prior
 * Kilo thread roots, and pins this attempt's head SHA so a later ref movement or
 * retargeted review row cannot widen the target.
 */
import type { PlatformIntegration } from '@kilocode/db/schema';
import type {
  CodeReviewAgentConfig,
  CodeReviewThreadResolutionBinding,
} from '@kilocode/db/schema-types';
import type { CloudAgentCodeReview } from '@kilocode/db/schema';
import { supportsAutoResolveFixedThreads } from '@kilocode/app-shared/code-review';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { manualThreadResolutionRefusal } from './manual-eligibility';
import { automatedReviewBranchExclusion } from '@/lib/code-reviews/core/branch-exclusions';
import {
  readGitHubThreadResolutionState,
  selectGitHubCandidates,
} from '@/lib/provider-review/github-thread-resolution';
import {
  readGitLabThreadResolutionState,
  selectGitLabCandidates,
} from '@/lib/provider-review/gitlab-thread-resolution';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import { GitHubAppIdentityError } from '@/lib/integrations/platforms/github/app-identity';
import { THREAD_RESOLUTION_EVENTS } from './events';

export const MAX_THREAD_RESOLUTION_CANDIDATES = 10;

export type ThreadResolutionBindingInput = {
  review: CloudAgentCodeReview;
  config: CodeReviewAgentConfig;
  isManualReview: boolean;
  previousHeadSha: string | null;
  integration: PlatformIntegration;
  gitlab?: { accessToken: string; instanceUrl: string };
};

function logSkip(
  review: CloudAgentCodeReview,
  reason: string,
  extra: Record<string, unknown> = {}
): null {
  logExceptInTest(THREAD_RESOLUTION_EVENTS.bindingSkipped, {
    reviewId: review.id,
    platform: review.platform,
    reason,
    ...extra,
  });
  return null;
}

/**
 * Whether the stored repository selection still includes this review's
 * repository. Absence of an immutable repository id fails closed.
 */
function repositoryStillSelected(
  config: CodeReviewAgentConfig,
  review: CloudAgentCodeReview
): boolean {
  if (config.repository_selection_mode !== 'selected') return true;

  const selected = config.selected_repository_ids ?? [];
  if (review.platform === 'github') {
    if (!review.provider_repository_id) return false;
    const repositoryId = Number(review.provider_repository_id);
    return Number.isSafeInteger(repositoryId) && selected.includes(repositoryId);
  }

  if (review.platform === 'gitlab') {
    const projectId = review.platform_project_id;
    if (projectId === null) return false;
    if (selected.includes(projectId)) return true;
    return (config.manually_added_repositories ?? []).some(item => item.id === projectId);
  }

  return false;
}

function exclusionRepositoryId(review: CloudAgentCodeReview): number | string | null {
  if (review.platform === 'github') {
    if (!review.provider_repository_id) return null;
    const repositoryId = Number(review.provider_repository_id);
    return Number.isSafeInteger(repositoryId) ? repositoryId : null;
  }
  if (review.platform === 'gitlab') {
    return review.platform_project_id ?? review.provider_repository_id;
  }
  return null;
}

/**
 * Build the binding this attempt may resolve against, or null when the feature
 * does not apply. Provider read failures are non-fatal for the review.
 */
export async function buildThreadResolutionBinding(
  input: ThreadResolutionBindingInput
): Promise<CodeReviewThreadResolutionBinding | null> {
  const { review, config, isManualReview, previousHeadSha, integration } = input;

  // A manual run resolves threads only when it publishes to GitHub: a Kilo-only
  // run has no provider summary to correct, and GitLab keeps resolution for
  // automatic reviews only.
  if (isManualReview) {
    const refusal = manualThreadResolutionRefusal(review);
    if (refusal !== null) return logSkip(review, refusal);
  }
  if (config.auto_resolve_fixed_threads !== true) return logSkip(review, 'setting_off');
  if (!supportsAutoResolveFixedThreads(review.platform)) {
    return logSkip(review, 'platform_unsupported');
  }
  if (!previousHeadSha) return logSkip(review, 'no_previous_review');
  if (previousHeadSha === review.head_sha) return logSkip(review, 'same_head');
  if (!review.provider_repository_id) return logSkip(review, 'repository_id_missing');
  if (!repositoryStillSelected(config, review)) return logSkip(review, 'repository_not_selected');

  const repositoryId = exclusionRepositoryId(review);
  if (repositoryId === null) return logSkip(review, 'repository_id_missing');
  if (
    automatedReviewBranchExclusion(config, {
      repositoryId,
      headBranch: review.head_ref,
    }) !== null
  ) {
    return logSkip(review, 'branch_excluded');
  }

  if (
    integration.integration_status !== 'active' ||
    integration.auth_invalid_at !== null ||
    integration.suspended_at !== null ||
    integration.github_disconnected_at !== null
  ) {
    return logSkip(review, 'integration_inactive');
  }

  try {
    if (review.platform === 'github') {
      if (!integration.platform_installation_id) {
        return logSkip(review, 'installation_missing');
      }
      const appType = (integration.github_app_type || 'standard') as GitHubAppType;
      const purpose =
        integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';
      const repositoryId = Number(review.provider_repository_id);
      if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
        return logSkip(review, 'repository_id_invalid');
      }
      const [owner, repo] = review.repo_full_name.split('/');
      if (!owner || !repo) return logSkip(review, 'repository_name_invalid');

      const state = await readGitHubThreadResolutionState({
        installationId: integration.platform_installation_id,
        appType,
        repositoryId,
        integrationId: integration.id,
        purpose,
        owner,
        repo,
        prNumber: review.pr_number,
      });
      if (!state.canResolveThreads) {
        return logSkip(review, 'installation_cannot_resolve');
      }

      const candidates = selectGitHubCandidates({
        state,
        currentHeadSha: review.head_sha,
        maxCandidates: MAX_THREAD_RESOLUTION_CANDIDATES,
      });
      if (candidates.length === 0) return logSkip(review, 'no_candidates');

      if (state.truncated) {
        logExceptInTest(THREAD_RESOLUTION_EVENTS.candidatesUnavailable, {
          reviewId: review.id,
          platform: review.platform,
          reason: 'read_truncated',
        });
      }

      logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
        reviewId: review.id,
        platform: review.platform,
        stage: 'bound',
        candidates: candidates.length,
      });

      return {
        version: 1,
        platform: 'github',
        ownerType: review.owned_by_user_id ? 'user' : 'org',
        ownerId: review.owned_by_user_id ?? review.owned_by_organization_id ?? '',
        integrationId: integration.id,
        providerRepositoryId: review.provider_repository_id,
        repoFullName: review.repo_full_name,
        prNumber: review.pr_number,
        previousHeadSha,
        pinnedHeadSha: review.head_sha,
        candidates,
      };
    }

    if (review.platform === 'gitlab') {
      const projectId = review.platform_project_id;
      const instanceUrl = review.gitlab_instance_url ?? input.gitlab?.instanceUrl;
      if (projectId === null || !instanceUrl || !input.gitlab) {
        return logSkip(review, 'gitlab_credential_missing');
      }

      const state = await readGitLabThreadResolutionState({
        accessToken: input.gitlab.accessToken,
        instanceUrl,
        projectPath: review.repo_full_name,
        mrIid: review.pr_number,
      });
      if (state.state !== 'opened') return logSkip(review, 'merge_request_not_open');
      if (state.headSha !== review.head_sha) return logSkip(review, 'head_mismatch');

      const candidates = selectGitLabCandidates({
        state,
        currentHeadSha: review.head_sha,
        maxCandidates: MAX_THREAD_RESOLUTION_CANDIDATES,
      });
      if (candidates.length === 0) return logSkip(review, 'no_candidates');

      if (state.truncated) {
        logExceptInTest(THREAD_RESOLUTION_EVENTS.candidatesUnavailable, {
          reviewId: review.id,
          platform: review.platform,
          reason: 'read_truncated',
        });
      }

      logExceptInTest(THREAD_RESOLUTION_EVENTS.result, {
        reviewId: review.id,
        platform: review.platform,
        stage: 'bound',
        candidates: candidates.length,
      });

      return {
        version: 1,
        platform: 'gitlab',
        ownerType: review.owned_by_user_id ? 'user' : 'org',
        ownerId: review.owned_by_user_id ?? review.owned_by_organization_id ?? '',
        integrationId: integration.id,
        providerRepositoryId: review.provider_repository_id,
        repoFullName: review.repo_full_name,
        prNumber: review.pr_number,
        previousHeadSha,
        pinnedHeadSha: review.head_sha,
        candidates,
      };
    }

    return logSkip(review, 'platform_unsupported');
  } catch (error) {
    const identityUnverified = error instanceof GitHubAppIdentityError;
    logExceptInTest(THREAD_RESOLUTION_EVENTS.candidatesUnavailable, {
      reviewId: review.id,
      platform: review.platform,
      reason: identityUnverified ? 'app_identity_unverified' : 'read_failed',
      ...(identityUnverified
        ? { identityReason: error.reason }
        : { error: error instanceof Error ? error.message : String(error) }),
    });
    return null;
  }
}
