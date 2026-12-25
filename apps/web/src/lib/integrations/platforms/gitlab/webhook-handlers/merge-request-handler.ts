import { getUniqueViolationConstraint } from '@/lib/db-errors';
import { NextResponse } from 'next/server';
import { addBreadcrumb, captureException } from '@sentry/nextjs';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import type { MergeRequestPayload } from '../webhook-schemas';
import { GITLAB_ACTION, PLATFORM } from '@/lib/integrations/core/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  cancelActiveCodeReviewsById,
  createCodeReview,
  createVerifiedGitLabWebhookReview,
  cancelSupersededReviewsForPR,
  findActiveProviderPublishingReview,
  findExistingReview,
  findActiveReviewsForPR,
  updateReviewHeadShaAndCheckRun,
  type CancelledReviewRow,
  type ReviewScope,
} from '@/lib/code-reviews/db/code-reviews';
import type { GitLabLegacyReviewIdentity } from '@/lib/code-reviews/db/gitlab-review-identity';
import { tryDispatchPendingReviews } from '@/lib/code-reviews/dispatch/dispatch-pending-reviews';
import { getGitLabReviewProjectConfig } from '@/lib/agent-config/db/agent-configs';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type { Owner } from '@/lib/code-reviews/core';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import {
  addReactionToMR,
  fetchGitLabMergeRequest,
  isMergeCommit,
  setCommitStatus,
} from '../adapter';
import {
  buildGitLabPlatformRepositoryId,
  buildGitLabMergeRequestUrl,
  normalizeGitLabInstanceUrl,
} from '../instance-url';
import { resolveGitLabCommitStatusRef } from '../commit-status-ref';
import { z } from 'zod';
import { resolveMergeRequestHeadRef } from './merge-request-checkout-ref';
import { automatedReviewBranchExclusion } from '@/lib/code-reviews/core/branch-exclusions';
import { CreateReviewParamsSchema } from '@/lib/code-reviews/core/schemas';
import { logBranchExclusionSkip } from '@/lib/code-reviews/core/branch-exclusion-log';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import {
  getIntegrationById,
  type GitLabWebhookIntegration,
} from '@/lib/integrations/db/platform-integrations';
import {
  getOrCreateProjectAccessToken,
  getValidGitLabProjectAccessToken,
} from '@/lib/integrations/gitlab-service';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  logAutomatedReviewAdmissionSkipped,
  readAutomatedReviewAdmission,
} from '@/lib/code-reviews/core/organization-admission';
import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import {
  isPullRequestClosedCancellation,
  retryFailedCodeReview,
} from '@/lib/code-reviews/retry-review';
import type { GitLabCredentialActor } from '../credential-broker-client';

const SUPERSEDED_BY_NEW_PUSH_REASON = CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush;
const DUPLICATE_MERGE_CONTINUATION_REASON =
  CODE_REVIEW_CANCELLATION_MESSAGES.supersededByDuplicateMergeCommitContinuation;

type ProjectWebhookBinding = {
  integration: PlatformIntegration;
  projectId: number;
  instanceUrl: string;
  claimDelivery: () => Promise<boolean>;
};

const gitLabWebhookMergeRequestIdentity = z.object({
  iid: z.number().int().positive(),
  state: z.literal('opened'),
  draft: z.boolean().optional(),
  work_in_progress: z.boolean().optional(),
  source_project_id: z.number().int().positive(),
  target_project_id: z.number().int().positive(),
  source_branch: z.string().min(1),
  target_branch: z.string().min(1),
  sha: z.string().min(1),
  web_url: z.string(),
});

async function verifyProjectWebhookCheckout(
  payload: MergeRequestPayload,
  binding: ProjectWebhookBinding,
  headSha: string,
  accessToken: string
): Promise<boolean> {
  const { object_attributes: mr, project } = payload;
  const projectPath = project.path_with_namespace.split('/');
  if (projectPath.some(segment => !segment || segment === '.' || segment === '..')) return false;
  const canonicalUrl = buildGitLabMergeRequestUrl(
    binding.instanceUrl,
    project.path_with_namespace,
    mr.iid
  );
  const provider = gitLabWebhookMergeRequestIdentity.safeParse(
    await fetchGitLabMergeRequest({
      accessToken,
      projectId: binding.projectId,
      mrIid: mr.iid,
      instanceUrl: binding.instanceUrl,
    })
  );
  if (!provider.success) return false;
  const detail = provider.data;
  return (
    !detail.draft &&
    !detail.work_in_progress &&
    project.id === binding.projectId &&
    mr.target_project_id === binding.projectId &&
    detail.target_project_id === binding.projectId &&
    detail.iid === mr.iid &&
    detail.source_project_id === mr.source_project_id &&
    detail.source_branch === mr.source_branch &&
    detail.target_branch === mr.target_branch &&
    detail.sha === headSha &&
    detail.web_url === canonicalUrl &&
    mr.url === canonicalUrl
  );
}

export /**
 * A durable, cross-instance claim for one project's recovery. The holder writes a unique owner
 * token with `SET NX PX`, retries within a bounded budget, and releases with an atomic
 * compare-and-delete so a stale holder can never delete a newer claim. A copy that cannot claim
 * never runs recovery; it answers a retryable refusal instead.
 */
const GITLAB_RECOVERY_CLAIM_MS = 60_000;
const GITLAB_RECOVERY_RENEW_MS = 20_000;
const GITLAB_RECOVERY_ACQUIRE_ATTEMPTS = 20;
const GITLAB_RECOVERY_ACQUIRE_DELAY_MS = 250;
const RENEW_CLAIM_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';
const RELEASE_CLAIM_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** A duplicate delivery that could not claim the recovery; the provider is asked to retry. */
class GitLabRecoveryBusyError extends Error {
  override name = 'GitLabRecoveryBusyError';
}

async function withGitLabProjectRecoveryLock<T>(
  integrationId: string,
  projectId: string,
  recover: (assertLeaseOwned: () => void) => Promise<T>
): Promise<T> {
  const key = `gitlab-project-recovery:${integrationId}:${projectId}`;
  const owner = crypto.randomUUID();
  let redis;
  try {
    redis = await getRedisClient();
  } catch {
    // No Redis configured: only a single-instance test or development run may proceed, because
    // there is no other instance to fence against. Production refuses.
    if (process.env.NODE_ENV === 'test' || process.env.NODE_ENV === 'development') {
      return recover(() => undefined);
    }
    throw new GitLabRecoveryBusyError('GitLab project recovery is unavailable');
  }
  let acquired = false;
  for (let attempt = 0; attempt < GITLAB_RECOVERY_ACQUIRE_ATTEMPTS && !acquired; attempt += 1) {
    try {
      acquired = (await redis.set(key, owner, { nx: true, px: GITLAB_RECOVERY_CLAIM_MS })) !== null;
    } catch {
      throw new GitLabRecoveryBusyError('GitLab project recovery is unavailable');
    }
    if (!acquired) await delay(GITLAB_RECOVERY_ACQUIRE_DELAY_MS);
  }
  if (!acquired) throw new GitLabRecoveryBusyError('GitLab project recovery is busy');
  // Renew the lease while the recovery is live, so provider work can never outlive its claim.
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    void redis
      .eval(RENEW_CLAIM_SCRIPT, [key], [owner, String(GITLAB_RECOVERY_CLAIM_MS)])
      .then(renewed => {
        // A zero answer means another holder owns the key: this recovery no longer holds it.
        if (renewed === 0) leaseLost = true;
      })
      .catch(() => {
        leaseLost = true;
      });
  }, GITLAB_RECOVERY_RENEW_MS);
  // The heartbeat keeps the claim alive for as long as the provider work runs; cleanup runs once
  // the recovery itself settles, so the claim is never released under live work.
  const assertLeaseOwned = () => {
    if (leaseLost) throw new GitLabRecoveryBusyError('GitLab project recovery lost its claim');
  };
  try {
    assertLeaseOwned();
    const result = await recover(assertLeaseOwned);
    if (leaseLost) throw new GitLabRecoveryBusyError('GitLab project recovery lost its claim');
    return result;
  } finally {
    clearInterval(heartbeat);
    try {
      await redis.eval(RELEASE_CLAIM_SCRIPT, [key], [owner]);
    } catch {
      // The claim expires on its own.
    }
  }
}

export async function handleMergeRequestCodeReview(
  payload: MergeRequestPayload,
  integration: GitLabWebhookIntegration,
  binding?: ProjectWebhookBinding
) {
  const { object_attributes: mr, project } = payload;

  try {
    logExceptInTest('Merge request event received:', {
      action: mr.action,
      mr_iid: mr.iid,
      project: project.path_with_namespace,
      title: mr.title,
      author: payload.user?.username,
    });

    if (mr.draft === true || mr.work_in_progress === true) {
      logExceptInTest('Skipping draft/WIP MR:', {
        mr_iid: mr.iid,
        project: project.path_with_namespace,
      });
      return NextResponse.json({ message: 'Skipped draft MR' }, { status: 200 });
    }

    logExceptInTest('Integration fields:', {
      id: integration.id,
      owned_by_organization_id: integration.owned_by_organization_id,
      owned_by_user_id: integration.owned_by_user_id,
      kilo_requester_user_id: integration.kilo_requester_user_id,
    });

    const orgBotUserId = integration.owned_by_organization_id
      ? await getBotUserId(integration.owned_by_organization_id, 'code-review')
      : null;

    const owner: Owner = integration.owned_by_organization_id
      ? {
          type: 'org',
          id: integration.owned_by_organization_id,
          userId: (orgBotUserId ?? integration.kilo_requester_user_id) as string,
        }
      : {
          type: 'user',
          id: integration.owned_by_user_id as string,
          userId: integration.owned_by_user_id as string,
        };

    if (!owner.userId) {
      logExceptInTest('No valid user ID found for integration:', {
        integrationId: integration.id,
        ownedByOrgId: integration.owned_by_organization_id,
        ownedByUserId: integration.owned_by_user_id,
        kiloRequesterId: integration.kilo_requester_user_id,
      });
      return NextResponse.json({ message: 'Integration missing user context' }, { status: 500 });
    }
    const credentialActor: GitLabCredentialActor = {
      userId: owner.userId,
      ...(owner.type === 'org' ? { organizationId: owner.id } : {}),
    };

    const agentConfig = await getGitLabReviewProjectConfig(owner, project.id);

    if (!agentConfig || !agentConfig.is_enabled) {
      logExceptInTest(
        `Code review agent not enabled for ${owner.type} ${owner.id} (project: ${project.path_with_namespace})`
      );
      return NextResponse.json(
        { message: 'Code review agent not enabled for this project' },
        { status: 200 }
      );
    }

    logExceptInTest(
      `Code review agent enabled for ${owner.type} ${owner.id}, processing ${project.path_with_namespace}!${mr.iid}`
    );

    if (!agentConfig.projectSelected) {
      logExceptInTest(
        `Project ${project.path_with_namespace} (ID: ${project.id}) not in allowed list for ${owner.type} ${owner.id}`
      );
      return NextResponse.json(
        { message: 'Project not configured for code reviews' },
        { status: 200 }
      );
    }

    logExceptInTest(
      `Project ${project.path_with_namespace} (ID: ${project.id}) is in allowed list, proceeding with review`
    );

    const headSha = mr.last_commit?.id;
    if (!headSha) {
      logExceptInTest('No head commit SHA found in MR payload:', {
        mr_iid: mr.iid,
        project: project.path_with_namespace,
      });
      return NextResponse.json({ message: 'No head commit found' }, { status: 400 });
    }
    if (!CreateReviewParamsSchema.shape.headSha.safeParse(headSha).success) {
      logExceptInTest('Invalid head commit SHA in MR payload:', {
        mr_iid: mr.iid,
        project: project.path_with_namespace,
      });
      return NextResponse.json({ message: 'Invalid head commit SHA' }, { status: 400 });
    }
    if (!CreateReviewParamsSchema.shape.prUrl.safeParse(mr.url).success) {
      logExceptInTest('Invalid merge request URL in MR payload:', {
        mr_iid: mr.iid,
        project: project.path_with_namespace,
      });
      return NextResponse.json({ message: 'Invalid merge request URL' }, { status: 400 });
    }

    let providerRepositoryId: string | undefined;
    // Recovery runs first: a stored credential that is missing or broken is re-provisioned under
    // the caller's live grant. Recovery is serialized per project, so two concurrent copies of one
    // webhook cannot each mint a provider token. The checkout check below still runs on the
    // credential this call resolved.
    let boundAccessToken: string | undefined;
    if (binding) {
      try {
        boundAccessToken = await withGitLabProjectRecoveryLock(
          binding.integration.id,
          String(binding.projectId),
          assertLeaseOwned =>
            getOrCreateProjectAccessToken(
              binding.integration,
              binding.projectId,
              credentialActor,
              assertLeaseOwned
            )
        );
      } catch (error) {
        if (error instanceof GitLabRecoveryBusyError) {
          return NextResponse.json(
            { error: 'recovery_in_progress', message: error.message },
            { status: 503, headers: { 'Retry-After': '2' } }
          );
        }
        throw error;
      }
    }
    if (binding && boundAccessToken !== undefined) {
      if (!(await verifyProjectWebhookCheckout(payload, binding, headSha, boundAccessToken))) {
        return NextResponse.json(
          { message: 'Merge request no longer matches webhook' },
          { status: 200 }
        );
      }
      if (!(await binding.claimDelivery())) {
        return NextResponse.json({ message: 'Duplicate event' }, { status: 200 });
      }
      providerRepositoryId = buildGitLabPlatformRepositoryId(binding);
    }

    const fullIntegration = binding?.integration ?? (await getIntegrationById(integration.id));
    const metadata = fullIntegration?.metadata as {
      gitlab_instance_url?: string;
    } | null;
    const instanceUrl = normalizeGitLabInstanceUrl(metadata?.gitlab_instance_url);
    const reviewScope = {
      owner,
      platform: 'gitlab',
      repoFullName: project.path_with_namespace,
      prNumber: mr.iid,
      platformIntegrationId: integration.id,
      providerRepositoryId: providerRepositoryId ?? null,
      gitLabInstanceUrl: instanceUrl,
    } satisfies ReviewScope;
    const dedupScope = providerRepositoryId
      ? reviewScope
      : { ...reviewScope, gitLabInstanceUrl: undefined };
    const gitLabLegacyReview = {
      platformIntegrationId: integration.id,
      platformProjectId: project.id,
      prUrl: buildGitLabMergeRequestUrl(instanceUrl, project.path_with_namespace, mr.iid),
    };

    // Branch exclusions skip automatic admission. Computed before the merge-commit
    // optimization so an excluded merge update cannot migrate a review to the new SHA or
    // publish a fresh pending status, which would keep alive a review the exclusion skips.
    // Manual reviews and direct user retries never reach this handler.
    const branchExclusionScope = automatedReviewBranchExclusion(
      agentConfig.branchExclusions ?? {},
      {
        repositoryId: project.id,
        headBranch: mr.source_branch,
      }
    );

    const { headRef } = resolveMergeRequestHeadRef(payload);

    // Skip merge commits on update (e.g. merging base branch into feature branch).
    // Runs before cancellation so that an in-flight review at an earlier SHA is preserved:
    // a merge commit introduces no new feature work and should not supersede the existing review.
    if (
      !binding &&
      branchExclusionScope === null &&
      (await shouldSkipUpdateForMergeCommit({
        action: mr.action,
        check: async () => {
          if (!fullIntegration) return false;
          if (mr.source_project_id !== project.id) return false;
          const accessToken = await getValidGitLabProjectAccessToken(
            fullIntegration,
            project.id,
            credentialActor
          );
          return isMergeCommit(accessToken, mr.source_project_id, headSha, instanceUrl);
        },
      }))
    ) {
      logExceptInTest('Skipping merge commit:', {
        mr_iid: mr.iid,
        project: project.path_with_namespace,
        head_sha: headSha,
      });

      // The preserved review is still pinned to the prior commit's status,
      // so any required 'kilo/code-review' gate would stay stuck on that
      // SHA while MR branch protection evaluates the new HEAD. Repoint the
      // review at the merge-commit SHA and drop a fresh pending status so
      // the eventual completion callback writes its final state to the
      // commit GitLab actually evaluates.
      await migrateInFlightReviewsToMergeCommitHead({
        integrationId: integration.id,
        projectId: project.id,
        newHeadSha: headSha,
        headRef,
        reviewScope,
        gitLabLegacyReview,
        credentialActor,
      });

      return NextResponse.json({ message: 'Skipped merge commit' }, { status: 200 });
    }

    const cancelledReviews = await cancelSupersededReviewsForPR(
      reviewScope,
      headSha,
      gitLabLegacyReview
    );
    if (providerRepositoryId && branchExclusionScope !== null) {
      const legacyCancelled = await cancelSupersededReviewsForPR(
        { ...reviewScope, providerRepositoryId: null, platformProjectId: project.id },
        headSha
      );
      cancelledReviews.push(...legacyCancelled);
    }

    if (cancelledReviews.length > 0) {
      const cancellationCounts = {
        pending: cancelledReviews.filter(review => review.prevStatus === 'pending').length,
        queued: cancelledReviews.filter(review => review.prevStatus === 'queued').length,
        running: cancelledReviews.filter(review => review.prevStatus === 'running').length,
      };

      logExceptInTest(
        `Cancelled ${cancelledReviews.length} superseded review(s) for ${project.path_with_namespace}!${mr.iid}`,
        cancellationCounts
      );

      await interruptCancelledReviews(cancelledReviews, SUPERSEDED_BY_NEW_PUSH_REASON, {
        repo: project.path_with_namespace,
        prNumber: mr.iid,
      });
    }

    // Status cleanup must run before the duplicate-review return so
    // redeliveries still clean up stale statuses on superseded SHAs even
    // when the new review already exists.

    if (cancelledReviews.length > 0 && fullIntegration) {
      await setCancelledGitLabStatuses({
        cancelledReviews,
        fullIntegration,
        instanceUrl,
        description: SUPERSEDED_BY_NEW_PUSH_REASON,
        credentialActor,
      });
    }

    // The exclusion is consumed only after superseded cancellation and provider status cleanup.
    if (branchExclusionScope !== null) {
      logBranchExclusionSkip(reviewScope, branchExclusionScope);
      return NextResponse.json({ message: 'Skipped excluded branch' }, { status: 200 });
    }

    const existingReview = await findExistingReview(dedupScope, headSha);

    if (existingReview) {
      // A late review cancelled because the merge request closed unmerged can be
      // restarted at the same commit when the merge request is reopened. Only a
      // reopen restarts it; a delayed delivery for another action must not.
      if (mr.action === GITLAB_ACTION.REOPEN && isPullRequestClosedCancellation(existingReview)) {
        // A restart starts a session, so it passes the same admission gate as a
        // new delivery.
        const admission = await readAutomatedReviewAdmission(owner, 'gitlab');
        if (admission === 'access_blocked') {
          logAutomatedReviewAdmissionSkipped('gitlab');
          return NextResponse.json(
            { message: `${ORGANIZATION_TRIAL_EXPIRED_MESSAGE} Code review skipped.` },
            { status: 200 }
          );
        }
        if (admission === 'check_failed') {
          return NextResponse.json(
            { message: 'Could not check code review admission' },
            { status: 503 }
          );
        }

        const retry = await retryFailedCodeReview({
          review: existingReview,
          owner,
          retryReason: 'pull_request_reopened',
        });
        if (retry.outcome === 'retried' || retry.outcome === 'already_in_flight') {
          logExceptInTest('Restarted a review cancelled when its merge request closed', {
            reviewId: existingReview.id,
            action: mr.action,
          });
          // A legacy shared-token webhook has no verified project binding, and a
          // mismatched instance cannot prove the row belongs to this project.
          // Both withhold the review identifier from the response.
          const canReturnIdentifiers =
            binding !== undefined && existingReview.gitlab_instance_url === binding.instanceUrl;
          return NextResponse.json(
            {
              message: 'Review restarted for this commit',
              ...(canReturnIdentifiers ? { reviewId: existingReview.id } : {}),
            },
            { status: 200 }
          );
        }
        logExceptInTest(
          JSON.stringify({
            event: 'code_review.reopen_restart_skipped',
            platform: 'gitlab',
            outcome: retry.outcome,
          })
        );
      }

      if (!binding || existingReview.gitlab_instance_url !== binding.instanceUrl) {
        return NextResponse.json(
          { message: 'Review already exists for this commit' },
          { status: 200 }
        );
      }
      logExceptInTest(
        `Duplicate code review detected for ${project.path_with_namespace}!${mr.iid} @ ${headSha}`
      );
      return NextResponse.json(
        {
          message: 'Review already exists for this commit',
          reviewId: existingReview.id,
          sessionId: existingReview.session_id,
        },
        { status: 200 }
      );
    }

    // An access-blocked organization cannot run a new review's session, so this
    // delivery stops before a review row or commit status exists. It runs after
    // the merge-head migration, superseded cancellation, provider status
    // cleanup and the duplicate-head check above, so existing maintenance is
    // kept and an already-reviewed head is not counted as an entitlement skip.
    // The next merge-request event re-evaluates the current plan state.
    const admission = await readAutomatedReviewAdmission(owner, 'gitlab');
    if (admission === 'access_blocked') {
      logAutomatedReviewAdmissionSkipped('gitlab');
      return NextResponse.json(
        { message: `${ORGANIZATION_TRIAL_EXPIRED_MESSAGE} Code review skipped.` },
        { status: 200 }
      );
    }
    if (admission === 'check_failed') {
      // The lookup error can carry the organization id, so the response is generic.
      return NextResponse.json(
        { message: 'Could not check code review admission' },
        { status: 503 }
      );
    }

    if (
      await findActiveProviderPublishingReview({
        platformIntegrationId: integration.id,
        repoFullName: project.path_with_namespace,
        prNumber: mr.iid,
        gitLabInstanceUrl: instanceUrl,
        gitLabLegacyReview,
        retiringGitLabWebhookOwner: providerRepositoryId ? owner : undefined,
      })
    ) {
      return NextResponse.json(
        { message: 'A review is already publishing for this merge request' },
        { status: 503 }
      );
    }

    // The review record's session_id is updated async.
    const reviewParams = {
      owner,
      platformIntegrationId: integration.id,
      repoFullName: project.path_with_namespace,
      prNumber: mr.iid,
      prUrl: mr.url,
      prTitle: mr.title,
      prAuthor: payload.user.username,
      baseRef: mr.target_branch,
      headRef,
      headSha,
      platform: PLATFORM.GITLAB,
      platformProjectId: project.id,
      gitLabInstanceUrl: instanceUrl,
      providerRepositoryId,
      triggerSource: 'webhook',
    } as const;
    let reviewId: string;
    if (providerRepositoryId && fullIntegration) {
      const verified = await createVerifiedGitLabWebhookReview({
        ...reviewParams,
        providerRepositoryId,
      });
      reviewId = verified.reviewId;
      if (verified.cancelled.length > 0) {
        await interruptCancelledReviews(verified.cancelled, SUPERSEDED_BY_NEW_PUSH_REASON, {
          repo: project.path_with_namespace,
          prNumber: mr.iid,
        });
        await setCancelledGitLabStatuses({
          cancelledReviews: verified.cancelled,
          fullIntegration,
          instanceUrl,
          description: SUPERSEDED_BY_NEW_PUSH_REASON,
          credentialActor,
        });
      }
    } else {
      reviewId = await createCodeReview(reviewParams);
    }

    logExceptInTest(`Created code review ${reviewId} for ${project.path_with_namespace}!${mr.iid}`);

    if (fullIntegration) {
      try {
        const pratToken = await getOrCreateProjectAccessToken(
          fullIntegration,
          project.id,
          credentialActor
        );
        logExceptInTest(`Got PrAT for project ${project.path_with_namespace}`, {
          projectId: project.id,
        });

        try {
          const detailsUrl = `${APP_URL}/code-reviews/${reviewId}`;
          const ref = await resolveGitLabCommitStatusRef({
            accessToken: pratToken,
            projectId: project.id,
            mergeRequestIid: mr.iid,
            sha: headSha,
            instanceUrl,
            fallbackRef: headRef,
          });
          await setCommitStatus(
            pratToken,
            project.id,
            headSha,
            'pending',
            {
              targetUrl: detailsUrl,
              description: 'Kilo Code Review queued',
              ref,
            },
            instanceUrl
          );
          logExceptInTest(
            `Set commit status 'pending' on ${project.path_with_namespace}!${mr.iid}`
          );
        } catch (statusError) {
          // Non-blocking — review still proceeds if commit status fails
          logExceptInTest('Failed to set commit status:', statusError);
        }

        await addReactionToMR(pratToken, project.id, mr.iid, 'eyes', instanceUrl);
        logExceptInTest(`Added eyes reaction to ${project.path_with_namespace}!${mr.iid}`);
      } catch (reactionError) {
        // Non-blocking - log but don't fail the review
        // If this is a PrAT permission error, the review will fail later with a clear message
        logExceptInTest('Failed to add eyes reaction (PrAT may not be available):', {
          projectId: project.id,
          error: reactionError instanceof Error ? reactionError.message : String(reactionError),
        });
      }
    }

    // Review is created with status='pending' and dispatch will pick it up if slots available
    try {
      const dispatchResult = await tryDispatchPendingReviews(owner);

      logExceptInTest(`Dispatch attempt for ${project.path_with_namespace}!${mr.iid}`, {
        reviewId,
        dispatched: dispatchResult.dispatched,
        notDispatched: dispatchResult.notDispatched,
        activeCount: dispatchResult.activeCount,
      });
    } catch (dispatchError) {
      logExceptInTest('Error during dispatch:', dispatchError);
      captureException(dispatchError, {
        tags: { source: 'merge_request_webhook_dispatch' },
        extra: {
          reviewId,
          project: project.path_with_namespace,
          mrIid: mr.iid,
          owner,
        },
      });
      // Don't throw - review record created as pending, will be picked up later
    }

    return NextResponse.json(
      {
        message: 'Code review queued',
        reviewId,
      },
      { status: 202 }
    );
  } catch (error) {
    const constraint = getUniqueViolationConstraint(error);
    if (constraint === 'UQ_code_reviews_webhook_integration_repo_pr_sha_identity') {
      return NextResponse.json(
        { message: 'Review already exists for this commit' },
        { status: 200 }
      );
    }
    if (constraint === 'UQ_code_reviews_active_publisher_instance') {
      return NextResponse.json(
        { message: 'A review is already publishing for this merge request' },
        { status: 503 }
      );
    }
    logExceptInTest('Error processing code review:', error);
    captureException(error, {
      tags: { source: 'merge_request_webhook' },
      extra: {
        project: project.path_with_namespace,
        mrIid: mr.iid,
      },
    });

    return NextResponse.json(
      {
        error: 'Failed to trigger code review',
        message: error instanceof Error ? error.message : String(error),
      },
      { status: 500 }
    );
  }
}

/**
 * Decides whether a merge_request webhook should bail out because its head
 * commit is a merge commit (e.g. produced by clicking "Rebase" → merge, or a
 * manual `git merge main` pushed to the source branch). Only applies to
 * update events.
 *
 * The caller passes a `check` closure so this helper doesn't have to know how
 * to resolve the GitLab integration / access token. Fail-open: if `check`
 * throws, we return false so the review still proceeds.
 */
export async function shouldSkipUpdateForMergeCommit(args: {
  action: string | undefined;
  check: () => Promise<boolean>;
}): Promise<boolean> {
  if (args.action !== GITLAB_ACTION.UPDATE) return false;
  try {
    return await args.check();
  } catch (error) {
    logExceptInTest('Failed to check for merge commit, proceeding with review:', error);
    return false;
  }
}

async function interruptCancelledReviews(
  cancelledReviews: CancelledReviewRow[],
  reason: string,
  context: { repo: string; prNumber: number }
) {
  await Promise.allSettled(
    cancelledReviews
      .filter(review => review.prevStatus !== 'pending')
      .map(async review => {
        try {
          const response = await codeReviewWorkerClient.cancelReview(
            review.id,
            reason,
            review.latestActiveAttemptId ?? undefined,
            'superseded'
          );

          if (!response.success) {
            addBreadcrumb({
              category: 'code-review.cancel',
              level: 'info',
              message: 'Worker cancel returned success=false for cancelled review',
              data: {
                reviewId: review.id,
                prevStatus: review.prevStatus,
                repo: context.repo,
                prNumber: context.prNumber,
              },
            });
          }
        } catch (error) {
          logExceptInTest(`Failed to interrupt review ${review.id}:`, error);
        }
      })
  );
}

async function setCancelledGitLabStatuses(args: {
  cancelledReviews: CancelledReviewRow[];
  fullIntegration: PlatformIntegration;
  instanceUrl: string;
  description: string;
  credentialActor: GitLabCredentialActor;
}) {
  const gitlabCancelledReviews = args.cancelledReviews.flatMap(review => {
    if (
      review.platform === 'gitlab' &&
      review.platformProjectId != null &&
      review.headSha.length > 0
    ) {
      return [
        {
          headSha: review.headSha,
          platformProjectId: review.platformProjectId,
          mergeRequestIid: review.prNumber,
          ref: review.headRef,
        },
      ];
    }

    return [];
  });
  const projectAccessTokens = new Map<number, Promise<string>>();
  const getProjectAccessToken = (platformProjectId: number) => {
    let token = projectAccessTokens.get(platformProjectId);
    if (!token) {
      token = getOrCreateProjectAccessToken(
        args.fullIntegration,
        platformProjectId,
        args.credentialActor
      );
      projectAccessTokens.set(platformProjectId, token);
    }
    return token;
  };
  await Promise.allSettled(
    gitlabCancelledReviews.map(async review => {
      try {
        const pratToken = await getProjectAccessToken(review.platformProjectId);
        const ref = await resolveGitLabCommitStatusRef({
          accessToken: pratToken,
          projectId: review.platformProjectId,
          mergeRequestIid: review.mergeRequestIid,
          sha: review.headSha,
          instanceUrl: args.instanceUrl,
          fallbackRef: review.ref,
        });
        await setCommitStatus(
          pratToken,
          review.platformProjectId,
          review.headSha,
          'canceled',
          { description: args.description, ref },
          args.instanceUrl
        );
      } catch (error) {
        logExceptInTest(
          `Failed to cancel old commit status for ${review.headSha} on project ${review.platformProjectId}:`,
          error
        );
      }
    })
  );
}

/**
 * When a merge-commit update arrives and we bail out to preserve the
 * in-flight review, the review row still points at the previous SHA, so
 * the completion callback would post its final GitLab commit status on
 * the abandoned commit. Repoint the review at the merge-commit SHA and
 * drop a fresh pending status on it. Best-effort: any failure is logged
 * but does not fail the webhook.
 */
async function migrateInFlightReviewsToMergeCommitHead(args: {
  integrationId: string;
  projectId: number;
  newHeadSha: string;
  headRef: string;
  reviewScope: ReviewScope;
  gitLabLegacyReview: GitLabLegacyReviewIdentity;
  credentialActor: GitLabCredentialActor;
}) {
  try {
    const activeReviewIds = await findActiveReviewsForPR(
      args.reviewScope,
      args.newHeadSha,
      args.gitLabLegacyReview
    );
    if (activeReviewIds.length === 0) return;
    const [reviewIdToContinue, ...duplicateReviewIds] = activeReviewIds;
    if (!reviewIdToContinue) return;

    const fullIntegration = await getIntegrationById(args.integrationId);
    if (!fullIntegration) return;
    const metadata = fullIntegration.metadata as { gitlab_instance_url?: string } | null;
    const instanceUrl = normalizeGitLabInstanceUrl(metadata?.gitlab_instance_url);
    if (instanceUrl !== args.reviewScope.gitLabInstanceUrl) return;

    try {
      // Update the DB row first. If this fails we never touched the new SHA,
      // so there's nothing to clean up. If it succeeds but setCommitStatus
      // fails below, the eventual completion callback will still target the
      // correct (new) SHA — we just miss the transient pending badge.
      const moved = await updateReviewHeadShaAndCheckRun(
        reviewIdToContinue,
        args.newHeadSha,
        null,
        {
          instanceUrl,
          legacyReview: args.gitLabLegacyReview,
        }
      );
      if (!moved) return;
    } catch (reviewMigrateError) {
      logExceptInTest('Failed to migrate in-flight review onto merge commit head:', {
        reviewId: reviewIdToContinue,
        error: reviewMigrateError,
      });
      return;
    }

    if (duplicateReviewIds.length > 0) {
      try {
        const cancelledDuplicates = await cancelActiveCodeReviewsById(
          duplicateReviewIds,
          DUPLICATE_MERGE_CONTINUATION_REASON
        );
        if (cancelledDuplicates.length > 0) {
          await interruptCancelledReviews(
            cancelledDuplicates,
            DUPLICATE_MERGE_CONTINUATION_REASON,
            {
              repo: `gitlab-project-${args.projectId}`,
              prNumber: args.reviewScope.prNumber,
            }
          );
          await setCancelledGitLabStatuses({
            cancelledReviews: cancelledDuplicates,
            fullIntegration,
            instanceUrl,
            description: DUPLICATE_MERGE_CONTINUATION_REASON,
            credentialActor: args.credentialActor,
          });
        }
      } catch (duplicateCancelError) {
        logExceptInTest('Failed to cancel duplicate merge-continuation reviews:', {
          reviewIds: duplicateReviewIds,
          error: duplicateCancelError,
        });
      }
    }

    try {
      const pratToken = await getOrCreateProjectAccessToken(
        fullIntegration,
        args.projectId,
        args.credentialActor
      );
      const detailsUrl = `${APP_URL}/code-reviews/${reviewIdToContinue}`;
      const ref = await resolveGitLabCommitStatusRef({
        accessToken: pratToken,
        projectId: args.projectId,
        mergeRequestIid: args.reviewScope.prNumber,
        sha: args.newHeadSha,
        instanceUrl,
        fallbackRef: args.headRef,
      });
      await setCommitStatus(
        pratToken,
        args.projectId,
        args.newHeadSha,
        'pending',
        {
          targetUrl: detailsUrl,
          description: 'Kilo Code Review continuing from previous commit',
          ref,
        },
        instanceUrl
      );
      logExceptInTest(
        `Migrated review ${reviewIdToContinue} to merge-commit head ${args.newHeadSha} and set pending status`
      );
    } catch (statusError) {
      logExceptInTest('Failed to set pending status on merge-commit head:', statusError);
    }
  } catch (migrateError) {
    logExceptInTest('Failed to migrate in-flight review onto merge commit head:', migrateError);
  }
}

export async function handleMergeRequest(
  payload: MergeRequestPayload,
  integration: GitLabWebhookIntegration,
  binding?: ProjectWebhookBinding
) {
  const { action } = payload.object_attributes;

  switch (action) {
    case GITLAB_ACTION.OPEN:
    case GITLAB_ACTION.UPDATE:
    case GITLAB_ACTION.REOPEN:
      return handleMergeRequestCodeReview(payload, integration, binding);
    default:
      return NextResponse.json({ message: 'Event received' }, { status: 200 });
  }
}
