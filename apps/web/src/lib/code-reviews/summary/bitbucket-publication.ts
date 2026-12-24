import 'server-only';

import type { CloudAgentCodeReview, PlatformIntegration } from '@kilocode/db/schema';
import {
  BITBUCKET_MAX_REPOSITORY_ITEMS,
  CachedBitbucketRepositorySchema,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { getUnblockedBotUserForOrg } from '@/lib/bot-users/bot-user-service';
import { fetchBitbucketCodeReviewSummaryFromTokenService } from '@/lib/integrations/platforms/bitbucket/token-service-client';
import {
  getBitbucketWorkspaceIdentity,
  isEligibleBitbucketWorkspaceIntegration,
} from '@/lib/integrations/platforms/bitbucket/workspace-integration-eligibility';
import {
  verifyBitbucketReviewSummaryPublication,
  type BitbucketReviewSummaryUnknownReason,
} from './publication-status';

/**
 * The summary read is a background record after the completion claim. It must
 * settle well inside the callback sender's timeout so a slow broker cannot hold
 * the response or the queued-review dispatch.
 */
const BITBUCKET_SUMMARY_VERIFICATION_TIMEOUT_MS = 5_000;

/** Why the completion callback could not obtain a complete summary observation. */
export type BitbucketReviewSummaryUnverifiedReason =
  | 'organization_unavailable'
  | 'bot_unavailable'
  | 'integration_unavailable'
  | 'workspace_unavailable'
  | 'repository_unavailable'
  | 'summary_read_failed'
  | 'verification_timeout'
  | BitbucketReviewSummaryUnknownReason;

/** The Bitbucket publication verdict the completion callback records. */
export type BitbucketReviewSummaryCompletionVerification =
  | { kind: 'published'; commentId: number }
  | { kind: 'missing' }
  | { kind: 'unknown'; reason: BitbucketReviewSummaryUnverifiedReason };

/**
 * The review's repository identity from the integration's cached repository
 * set. The cached UUID is what binds the broker request to the repository the
 * review was triggered for; a row that no longer carries it is unverifiable.
 */
function repositoryIdentity(
  integration: PlatformIntegration,
  review: Pick<CloudAgentCodeReview, 'provider_repository_id' | 'repo_full_name'>
): { uuid: string; fullName: string } | null {
  const providerRepositoryId = review.provider_repository_id;
  if (!providerRepositoryId) return null;

  const repositories: unknown = integration.repositories;
  if (!Array.isArray(repositories)) return null;
  if (repositories.length > BITBUCKET_MAX_REPOSITORY_ITEMS) return null;

  const matched = repositories.find((candidate: unknown) => {
    if (candidate === null || typeof candidate !== 'object') return false;
    const entry = candidate as Record<string, unknown>;
    return entry.id === providerRepositoryId && entry.full_name === review.repo_full_name;
  });
  if (!matched) return null;

  const parsed = CachedBitbucketRepositorySchema.safeParse(matched);
  if (!parsed.success) return null;
  const repository = parsed.data;

  const [workspaceSlug, repositorySlug, extraSegment] = repository.full_name.split('/');
  if (
    workspaceSlug !== integration.platform_account_login ||
    !repositorySlug ||
    extraSegment !== undefined
  ) {
    return null;
  }
  return { uuid: repository.id, fullName: repository.full_name };
}

function unknown(
  reason: BitbucketReviewSummaryUnverifiedReason
): BitbucketReviewSummaryCompletionVerification {
  return { kind: 'unknown', reason };
}

/**
 * Verify the durable Code Reviewer summary for a completed Bitbucket review
 * through the Code Reviewer bot's grant broker. Every failure is a returned
 * `unknown`, never a throw: the completion callback must finish its effects and
 * keep the review completed even when the provider read cannot answer.
 *
 * The whole read is bounded, because the callback hands it to `after()` and
 * must not hold the response or the queued-review dispatch behind a slow
 * broker. A present comment is attributed to this attempt only when its
 * provider `updatedAt` is at or after the attempt start; the broker has
 * already proven the comment's type, author kind and complete scan.
 */
export async function verifyBitbucketReviewSummaryForCompletion(params: {
  review: Pick<
    CloudAgentCodeReview,
    'id' | 'owned_by_organization_id' | 'repo_full_name' | 'pr_number' | 'provider_repository_id'
  >;
  integration: PlatformIntegration;
  attemptStartedAt: string | null;
  /** Test override; production uses the bounded default. */
  timeoutMs?: number;
}): Promise<BitbucketReviewSummaryCompletionVerification> {
  const timeoutMs = params.timeoutMs ?? BITBUCKET_SUMMARY_VERIFICATION_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: BitbucketReviewSummaryCompletionVerification;

  try {
    result = await Promise.race([
      verifyBitbucketReviewSummary(params),
      new Promise<BitbucketReviewSummaryCompletionVerification>(resolve => {
        timer = setTimeout(() => resolve(unknown('verification_timeout')), timeoutMs);
      }),
    ]);
  } catch {
    result = unknown('summary_read_failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (result.kind === 'unknown') {
    logExceptInTest('[code-review-status] code_review_bitbucket_summary_unverified', {
      event: 'code_review_bitbucket_summary_unverified',
      reason: result.reason,
      reviewId: params.review.id,
    });
  }
  return result;
}

async function verifyBitbucketReviewSummary(params: {
  review: Pick<
    CloudAgentCodeReview,
    'id' | 'owned_by_organization_id' | 'repo_full_name' | 'pr_number' | 'provider_repository_id'
  >;
  integration: PlatformIntegration;
  attemptStartedAt: string | null;
}): Promise<BitbucketReviewSummaryCompletionVerification> {
  const organizationId = params.review.owned_by_organization_id;
  if (!organizationId) return unknown('organization_unavailable');

  if (!isEligibleBitbucketWorkspaceIntegration(params.integration, organizationId)) {
    return unknown('integration_unavailable');
  }
  const workspace = getBitbucketWorkspaceIdentity(params.integration);
  if (!workspace) return unknown('workspace_unavailable');

  const repository = repositoryIdentity(params.integration, params.review);
  if (!repository) return unknown('repository_unavailable');

  let botUserId: string;
  try {
    const bot = await getUnblockedBotUserForOrg(organizationId, 'code-review');
    if (!bot) return unknown('bot_unavailable');
    botUserId = bot.id;
  } catch {
    return unknown('bot_unavailable');
  }

  let result;
  try {
    result = await fetchBitbucketCodeReviewSummaryFromTokenService({
      botUserId,
      organizationId,
      workspace: {
        integrationId: params.integration.id,
        workspaceUuid: workspace.uuid,
        workspaceSlug: workspace.slug,
      },
      repository: {
        repositoryUuid: repository.uuid,
        repositoryFullName: repository.fullName,
      },
      pullRequestId: params.review.pr_number,
    });
  } catch {
    return unknown('summary_read_failed');
  }
  if (!result.success) return unknown('summary_read_failed');

  return verifyBitbucketReviewSummaryPublication({
    summary: result.summary,
    attemptStartedAt: params.attemptStartedAt,
  });
}
