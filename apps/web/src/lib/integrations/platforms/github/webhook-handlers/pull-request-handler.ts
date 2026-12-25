import { NextResponse } from 'next/server';
import { addBreadcrumb, captureException } from '@sentry/nextjs';
import type { PullRequestPayload } from '../webhook-schemas';
import { GITHUB_ACTION } from '@/lib/integrations/core/constants';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  CodeReviewActivePublisherConflictError,
  cancelSupersededReviewsForPR,
  createCodeReviewIfAbsent,
  findActiveReviewsForPR,
  findExistingReview,
  findReviewCoveringHeads,
  findSameHeadReviewForWebhook,
  settleCancelledReviews,
  supersedeActivePublisherAndCreateReview,
  updateReviewHeadShaAndCheckRun,
  type CancelledReviewRow,
  type CoveringReview,
  type ReviewScope,
} from '@/lib/code-reviews/db/code-reviews';
import { tryDispatchPendingReviews } from '@/lib/code-reviews/dispatch/dispatch-pending-reviews';
import { getAgentConfigForOwner } from '@/lib/agent-config/db/agent-configs';
import {
  councilHardExcludeReason,
  councilSelectionSkipReason,
  determineAutomatedReviewType,
  isCouncilActive,
  type AutomatedReviewPrFacts,
} from '@kilocode/worker-utils/code-review-council';
import {
  logAutomatedReviewAdmissionSkipped,
  readAutomatedReviewEntitlement,
} from '@/lib/code-reviews/core/organization-admission';
import { CODE_REVIEW_CANCELLATION_MESSAGES } from '@kilocode/app-shared/code-review';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import type { PlatformIntegration } from '@kilocode/db/schema';
import type { Owner } from '@/lib/code-reviews/core';
import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import type { CodeReviewAgentConfig } from '@/lib/agent-config/core/types';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/adapter';
import {
  addReactionToPR,
  createCheckRun,
  createGitHubInstallationClientScope,
  findLatestCheckRunId,
  getCheckRunConclusion,
  getPRHeadCommit,
  resolveMergeHeadContent,
  updateCheckRun,
} from '@/lib/integrations/platforms/github/adapter';
import { isNonTerminalCodeReviewStatus } from '@/lib/code-reviews/dispatch/dispatch-constants';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import { updateCheckRunId } from '@/lib/code-reviews/db/code-reviews';
import { resolvePullRequestCheckoutRef } from './pull-request-checkout-ref';
import { automatedReviewBranchExclusion } from '@/lib/code-reviews/core/branch-exclusions';
import { logBranchExclusionSkip } from '@/lib/code-reviews/core/branch-exclusion-log';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getCodeReviewActionRequiredState } from '@/lib/code-reviews/action-required';
import {
  isPullRequestClosedCancellation,
  retryFailedCodeReview,
} from '@/lib/code-reviews/retry-review';

export const PULL_REQUEST_CODE_REVIEW_ACTIONS: ReadonlySet<string> = new Set([
  GITHUB_ACTION.OPENED,
  GITHUB_ACTION.SYNCHRONIZE,
  GITHUB_ACTION.REOPENED,
  GITHUB_ACTION.READY_FOR_REVIEW,
]);

/**
 * Handles pull request events that trigger code review
 * (opened, synchronize, reopened)
 * Triggers cloud agent code review if agent config is enabled
 */
export async function handlePullRequestCodeReview(
  payload: PullRequestPayload,
  integration: PlatformIntegration
) {
  const { pull_request, repository } = payload;

  try {
    const checkoutRef = resolvePullRequestCheckoutRef(payload);

    logExceptInTest('Pull request event received:', {
      action: payload.action,
      pr_number: pull_request.number,
      repo: repository.full_name,
      title: pull_request.title,
      author: pull_request.user?.login,
    });
    logExceptInTest('Resolved pull request checkout ref:', {
      pr_number: pull_request.number,
      repo: repository.full_name,
      isForkPr: checkoutRef.isForkPr,
      headRepoFullName: checkoutRef.headRepoFullName,
      checkoutRef: checkoutRef.checkoutRef,
    });

    if (pull_request.draft === true) {
      logExceptInTest('Skipping draft PR:', {
        pr_number: pull_request.number,
        repo: repository.full_name,
      });
      return NextResponse.json({ message: 'Skipped draft PR' }, { status: 200 });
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
      return NextResponse.json(
        { message: 'Code review user context not configured' },
        { status: 200 }
      );
    }

    const agentConfig = await getAgentConfigForOwner(owner, 'code_review', 'github');

    if (!agentConfig || !agentConfig.is_enabled || getCodeReviewActionRequiredState(agentConfig)) {
      logExceptInTest(
        `Code review agent not enabled for ${owner.type} ${owner.id} (repo: ${repository.full_name})`
      );
      return NextResponse.json(
        { message: 'Code review agent not enabled for this repository' },
        { status: 200 }
      );
    }

    logExceptInTest(
      `Code review agent enabled for ${owner.type} ${owner.id}, processing ${repository.full_name}#${pull_request.number}`
    );

    const config = agentConfig.config as CodeReviewAgentConfig;

    // Bot PRs are skipped by default (enforced below). Compute the decision up front so the
    // merge-commit path also defers to it: otherwise a bot PR whose head is a merge commit
    // would be re-pointed to a new SHA with a fresh check run, keeping alive a review the guardrail
    // is meant to skip. When true, the PR falls through to cancellation + skip instead.
    const skipBotPullRequests = config.skip_bot_pull_requests ?? true;
    const isBotPullRequestSkip = skipBotPullRequests && pull_request.user.type === 'Bot';

    // Branch exclusions skip automatic admission the same way bots do. Computed here so
    // the merge-commit path defers to it too: a merge head on an excluded branch must not be
    // re-pointed to a new SHA with a fresh check run, which would keep alive a review the
    // exclusion is meant to skip. Manual reviews and direct user retries never reach this
    // handler, so a person's explicit request is unaffected.
    const branchExclusionScope = automatedReviewBranchExclusion(config, {
      repositoryId: repository.id,
      headBranch: pull_request.head.ref,
    });

    if (
      config?.repository_selection_mode === 'selected' &&
      Array.isArray(config?.selected_repository_ids)
    ) {
      const isRepositoryAllowed = config.selected_repository_ids.includes(repository.id);

      if (!isRepositoryAllowed) {
        logExceptInTest(
          `Repository ${repository.full_name} (ID: ${repository.id}) not in allowed list for ${owner.type} ${owner.id}`
        );
        return NextResponse.json(
          { message: 'Repository not configured for code reviews' },
          { status: 200 }
        );
      }

      logExceptInTest(
        `Repository ${repository.full_name} (ID: ${repository.id}) is in allowed list, proceeding with review`
      );
    }

    const appType = integration.github_app_type ?? 'standard';
    const reviewScope = {
      owner,
      platform: 'github',
      repoFullName: repository.full_name,
      prNumber: pull_request.number,
      platformIntegrationId: integration.id,
    } satisfies ReviewScope;
    const headFullName = checkoutRef.headRepoFullName ?? repository.full_name;
    const [headOwner, headRepoName] = headFullName.split('/');

    // Skip merge commits on synchronize (e.g. merging base branch into feature branch).
    // Runs before cancellation so that an in-flight review at an earlier SHA is preserved:
    // a merge commit introduces no new feature work and should not supersede the existing review.
    // The skip holds only while a review covers the content the head carries. A head that stacks
    // merges on branch commits no review has covered yet, or that takes code from outside the base
    // branch, must be reviewed here, or the pull request never gets a review at its head and a
    // repository that requires the Kilo check stays blocked.
    const mergeHeadContent =
      payload.action === GITHUB_ACTION.SYNCHRONIZE &&
      !isBotPullRequestSkip &&
      branchExclusionScope === null &&
      headOwner &&
      headRepoName
        ? await resolveMergeHeadContent({
            appType,
            baseSha: pull_request.base.sha,
            headSha: pull_request.head.sha,
            installationId: integration.platform_installation_id as string,
            owner: headOwner,
            repo: headRepoName,
          })
        : { kind: 'not_merge' as const };

    const coveringReview =
      mergeHeadContent.kind === 'review_content'
        ? await coveringReviewFor(reviewScope, mergeHeadContent.shas)
        : null;

    if (coveringReview !== null) {
      logExceptInTest('Skipping merge commit:', {
        pr_number: pull_request.number,
        repo: repository.full_name,
        head_sha: pull_request.head.sha,
      });

      // Branch protection evaluates the merge-commit head, where no check run exists yet. Note
      // the check run goes on the *base* repo (where branch protection lives and where the app is
      // installed), not the head/fork repo.
      const [baseOwner, baseRepoName] = repository.full_name.split('/');
      if (isNonTerminalCodeReviewStatus(coveringReview.status)) {
        // The preserved review's check run still sits on the prior SHA. Drop a fresh check run on
        // the new HEAD and repoint the review at it so its eventual completion callback updates the
        // gate on the commit GitHub actually evaluates.
        await migrateInFlightReviewsToMergeCommitHead({
          newHeadSha: pull_request.head.sha,
          integrationId: integration.id,
          installationId: integration.platform_installation_id as string,
          baseOwner,
          baseRepoName,
          appType,
          reviewScope,
        });
      } else {
        await gateMergeHeadFromCoveringReview({
          appType,
          baseOwner,
          baseRepoName,
          coveringReview,
          headSha: pull_request.head.sha,
          installationId: integration.platform_installation_id as string,
        });
      }

      return NextResponse.json({ message: 'Skipped merge commit' }, { status: 200 });
    }

    if (mergeHeadContent.kind !== 'not_merge') {
      logExceptInTest('Reviewing merge commit whose content no review covers:', {
        pr_number: pull_request.number,
        repo: repository.full_name,
        head_sha: pull_request.head.sha,
      });
    }

    // Supersede active reviews at another commit only after GitHub confirms
    // this delivery still names the pull request's current head. Deliveries can
    // arrive out of order, and a delayed one must not cancel the review of the
    // commit the pull request is on.
    const supersession = await supersedeOtherHeadReviews({
      scope: reviewScope,
      incomingHeadSha: pull_request.head.sha,
      integration,
      repositoryFullName: repository.full_name,
    });

    if (supersession.kind === 'stale') {
      logExceptInTest('github.review_webhook_stale_delivery', {
        event: 'github.review_webhook_stale_delivery',
        app_type: appType,
      });
      return NextResponse.json({ message: 'Stale delivery for an older commit' }, { status: 200 });
    }

    if (supersession.kind === 'unknown') {
      // confirmIncomingHead logged the stable head-unconfirmed event.
      return NextResponse.json(
        { message: 'Could not confirm the pull request head' },
        { status: 503 }
      );
    }

    if (supersession.kind === 'cancelled') {
      logExceptInTest(
        `Cancelled ${supersession.rows.length} superseded review(s) for ${repository.full_name}#${pull_request.number}`,
        countCancelledReviews(supersession.rows)
      );
      await cancelReviewWorkersAndCheckRuns({
        cancelledReviews: supersession.rows,
        integration,
        repositoryFullName: repository.full_name,
        prNumber: pull_request.number,
        appType,
      });
    }

    // Branch exclusion runs after supersession so an update to an excluded pull request still
    // cancels any stale in-flight review and resolves its check run, instead of leaving it stuck.
    if (branchExclusionScope !== null) {
      logBranchExclusionSkip(reviewScope, branchExclusionScope);
      return NextResponse.json({ message: 'Skipped excluded branch' }, { status: 200 });
    }

    // Feature-level guardrail: by default, skip automated reviews of bot-authored PRs
    // (dependabot/renovate/etc.) — high-volume, low-value dependency bumps otherwise consume review
    // compute and clutter the PR. Configurable per org via `skip_bot_pull_requests`. Applies to
    // standard and council reviews; manual reviews never reach this handler. Runs AFTER
    // supersession so a bot push still cancels any stale in-flight review and resolves its
    // check run, instead of leaving it stuck.
    if (isBotPullRequestSkip) {
      logExceptInTest('Skipping bot-authored PR:', {
        pr_number: pull_request.number,
        repo: repository.full_name,
        author: pull_request.user.login,
      });
      return NextResponse.json({ message: 'Skipped bot-authored PR' }, { status: 200 });
    }

    const existingReview = await findExistingReview(reviewScope, pull_request.head.sha);

    if (existingReview) {
      // A late review cancelled because the pull request closed unmerged can be
      // restarted at the same commit when the pull request is reopened. Only a
      // reopen restarts it; a delayed delivery for another action must not.
      if (
        payload.action === GITHUB_ACTION.REOPENED &&
        isPullRequestClosedCancellation(existingReview)
      ) {
        // A restart starts a session, so it passes the same admission and
        // review-type gates as a new delivery.
        const entitlement = await readAutomatedReviewEntitlement(owner, 'github');
        if (entitlement.admission === 'access_blocked') {
          logAutomatedReviewAdmissionSkipped('github');
          return NextResponse.json(
            { message: `${ORGANIZATION_TRIAL_EXPIRED_MESSAGE} Code review skipped.` },
            { status: 200 }
          );
        }
        if (entitlement.admission === 'check_failed') {
          return NextResponse.json(
            { message: 'Could not check code review admission' },
            { status: 503 }
          );
        }

        let canRestart = true;
        if (existingReview.review_type === 'council') {
          const councilConfigActive = isCouncilActive(config.council);
          // An inactive council config runs the stored row as standard, the same
          // decision the recovery sweep's restart admission makes, so it does
          // not block the restart. An active config that no longer selects
          // council does.
          if (councilConfigActive) {
            const councilEnabledForRepo =
              Array.isArray(config.council_enabled_repository_ids) &&
              config.council_enabled_repository_ids.includes(repository.id);
            const councilEntitled =
              councilConfigActive && councilEnabledForRepo ? entitlement.councilEntitled : false;
            const currentReviewType = determineAutomatedReviewType(
              {
                isDraft: pull_request.draft ?? false,
                isBot: pull_request.user.type === 'Bot',
                isFork: checkoutRef.isForkPr,
                author: pull_request.user.login,
                labels: (pull_request.labels ?? []).map(label => label.name),
              },
              {
                councilEntitled,
                councilConfigActive,
                councilEnabledForRepo,
                selection: { requiredLabels: config.council?.required_labels },
              }
            );
            canRestart = currentReviewType === 'council';
            if (!canRestart) {
              logExceptInTest(
                JSON.stringify({
                  event: 'code_review.reopen_restart_skipped',
                  platform: 'github',
                  outcome: 'review_type_not_selected',
                })
              );
            }
          }
        }

        if (canRestart) {
          const retry = await retryFailedCodeReview({
            review: existingReview,
            owner,
            retryReason: 'pull_request_reopened',
          });
          if (retry.outcome === 'retried' || retry.outcome === 'already_in_flight') {
            logExceptInTest('Restarted a review cancelled when its pull request closed', {
              reviewId: existingReview.id,
              action: payload.action,
            });
            return NextResponse.json(
              { message: 'Review restarted for this commit', reviewId: existingReview.id },
              { status: 200 }
            );
          }
          logExceptInTest(
            JSON.stringify({
              event: 'code_review.reopen_restart_skipped',
              platform: 'github',
              outcome: retry.outcome,
            })
          );
        }
      }

      logExceptInTest(
        `Duplicate code review detected for ${repository.full_name}#${pull_request.number} @ ${pull_request.head.sha}`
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
    // delivery stops before a review row or check run exists. It runs after the
    // merge-head carry-forward, supersession cleanup, the bot rule and the
    // duplicate-head check above, so an existing review or a bot push is not
    // counted as an entitlement skip. The next delivery, or the recovery sweep,
    // re-evaluates the plan.
    const entitlement = await readAutomatedReviewEntitlement(owner, 'github');
    if (entitlement.admission === 'access_blocked') {
      logAutomatedReviewAdmissionSkipped('github');
      return NextResponse.json(
        { message: `${ORGANIZATION_TRIAL_EXPIRED_MESSAGE} Code review skipped.` },
        { status: 200 }
      );
    }
    if (entitlement.admission === 'check_failed') {
      // The lookup error can carry the organization id, so the response is generic.
      return NextResponse.json(
        { message: 'Could not check code review admission' },
        { status: 503 }
      );
    }

    // Decide standard vs council for this automated review. Council is a per-repo opt-in and
    // requires an active council config + entitlement, resolved by the same snapshot as admission.
    // Falls back to 'standard' if any condition is missing, so a bad/absent council config never
    // blocks.
    const councilConfigActive = isCouncilActive(config.council);
    const councilEnabledForRepo =
      Array.isArray(config.council_enabled_repository_ids) &&
      config.council_enabled_repository_ids.includes(repository.id);
    const councilEntitled =
      councilConfigActive && councilEnabledForRepo ? entitlement.councilEntitled : false;
    // Hard, code-owned facts that can veto council even when it is otherwise available. Bot type and
    // fork origin are GitHub-authoritative (not author-controlled), so they cannot be spoofed to
    // reach the expensive council path.
    const prFacts: AutomatedReviewPrFacts = {
      isDraft: pull_request.draft ?? false,
      isBot: pull_request.user.type === 'Bot',
      isFork: checkoutRef.isForkPr,
      author: pull_request.user.login,
      labels: (pull_request.labels ?? []).map(label => label.name),
    };
    const councilSelection = { requiredLabels: config.council?.required_labels };
    const reviewType = determineAutomatedReviewType(prFacts, {
      councilEntitled,
      councilConfigActive,
      councilEnabledForRepo,
      selection: councilSelection,
    });
    if (
      councilEntitled &&
      councilConfigActive &&
      councilEnabledForRepo &&
      reviewType !== 'council'
    ) {
      // Council was available but downgraded; record why (a hard exclude or a selection gate).
      const downgradeReason =
        councilHardExcludeReason(prFacts) ?? councilSelectionSkipReason(prFacts, councilSelection);
      logExceptInTest(
        `Council downgraded for ${repository.full_name}#${pull_request.number}: ${downgradeReason}`,
        { pr_number: pull_request.number, repo: repository.full_name, reason: downgradeReason }
      );
    }

    const reviewParams = {
      owner,
      reviewType,
      platformIntegrationId: integration.id,
      repoFullName: repository.full_name,
      prNumber: pull_request.number,
      prUrl: pull_request.html_url as string,
      prTitle: pull_request.title,
      prAuthor: pull_request.user.login,
      prAuthorGithubId: String(pull_request.user.id),
      baseRef: pull_request.base.ref,
      headRef: checkoutRef.checkoutRef,
      headSha: pull_request.head.sha,
      platform: 'github' as const,
      providerRepositoryId: String(repository.id),
      triggerSource: 'webhook' as const,
    };

    let reviewId: string;
    try {
      // Creation is idempotent so a duplicate or concurrent delivery at this
      // head resolves to the existing review instead of failing the webhook on
      // the review identity unique index.
      const createdReview = await createCodeReviewIfAbsent(reviewScope, reviewParams);

      if (!createdReview.created) {
        logExceptInTest(
          `Duplicate code review detected for ${repository.full_name}#${pull_request.number} @ ${pull_request.head.sha}`
        );
        return NextResponse.json(
          {
            message: 'Review already exists for this commit',
            reviewId: createdReview.reviewId,
          },
          { status: 200 }
        );
      }

      reviewId = createdReview.reviewId;
    } catch (error) {
      if (!(error instanceof CodeReviewActivePublisherConflictError)) throw error;

      // The insert lost to another delivery that created an active review for
      // this pull request at a different commit. A manual review at this exact
      // commit already covers the delivery and must not be cancelled.
      const sameHeadReview = await findSameHeadReviewForWebhook(reviewScope, {
        platformIntegrationId: integration.id,
        repoFullName: repository.full_name,
        prNumber: pull_request.number,
        headSha: pull_request.head.sha,
      });
      if (sameHeadReview) {
        logExceptInTest(
          `Duplicate code review detected for ${repository.full_name}#${pull_request.number} @ ${pull_request.head.sha}`
        );
        return NextResponse.json(
          {
            message: 'Review already exists for this commit',
            reviewId: sameHeadReview.id,
          },
          { status: 200 }
        );
      }

      const blockerId = (await findActiveReviewsForPR(reviewScope, pull_request.head.sha))[0];
      if (!blockerId) {
        logExceptInTest('github.review_webhook_supersession_contention', {
          event: 'github.review_webhook_supersession_contention',
          app_type: appType,
          constraint: 'UQ_code_reviews_active_publisher_instance',
          retried: false,
        });
        return NextResponse.json(
          { message: 'Another review is still active for this pull request' },
          { status: 409 }
        );
      }

      // Cancelling another commit's review is only safe while this delivery
      // still names the pull request's current head.
      const verdict = await confirmIncomingHead({
        integration,
        repositoryFullName: repository.full_name,
        prNumber: pull_request.number,
        incomingHeadSha: pull_request.head.sha,
      });
      if (verdict === 'stale') {
        logExceptInTest('github.review_webhook_stale_delivery', {
          event: 'github.review_webhook_stale_delivery',
          app_type: appType,
        });
        return NextResponse.json(
          { message: 'Stale delivery for an older commit' },
          { status: 200 }
        );
      }
      if (verdict === 'unknown') {
        return NextResponse.json(
          { message: 'Could not confirm the pull request head' },
          { status: 503 }
        );
      }

      let retried;
      try {
        retried = await supersedeActivePublisherAndCreateReview({
          scope: reviewScope,
          params: reviewParams,
          blockerId,
        });
      } catch (retryError) {
        if (!(retryError instanceof CodeReviewActivePublisherConflictError)) throw retryError;
        logExceptInTest('github.review_webhook_supersession_contention', {
          event: 'github.review_webhook_supersession_contention',
          app_type: appType,
          constraint: 'UQ_code_reviews_active_publisher_instance',
          retried: true,
        });
        return NextResponse.json(
          { message: 'Another review is still active for this pull request' },
          { status: 409 }
        );
      }

      if (retried.kind === 'reused') {
        logExceptInTest(
          `Duplicate code review detected for ${repository.full_name}#${pull_request.number} @ ${pull_request.head.sha}`
        );
        return NextResponse.json(
          { message: 'Review already exists for this commit', reviewId: retried.reviewId },
          { status: 200 }
        );
      }

      reviewId = retried.reviewId;
      await settleCancelledReviews(retried.cancelled, 'superseded');
      if (retried.cancelled.length > 0) {
        logExceptInTest(
          `Cancelled ${retried.cancelled.length} superseded review(s) for ${repository.full_name}#${pull_request.number}`,
          countCancelledReviews(retried.cancelled)
        );
        await cancelReviewWorkersAndCheckRuns({
          cancelledReviews: retried.cancelled,
          integration,
          repositoryFullName: repository.full_name,
          prNumber: pull_request.number,
          appType,
        });
      }
    }

    logExceptInTest(
      `Created code review ${reviewId} for ${repository.full_name}#${pull_request.number}`
    );

    const [repoOwner, repoName] = repository.full_name.split('/');
    const clientScope = createGitHubInstallationClientScope();
    const purpose =
      integration.github_connection_role === 'agent_only' ? 'code_review' : 'workflow';

    const createCheck = (async () => {
      if (appType === 'lite') return;
      let checkRunId: number | undefined;
      try {
        const detailsUrl = `${APP_URL}/code-reviews/${reviewId}`;
        checkRunId = await createCheckRun(
          integration.platform_installation_id as string,
          repoOwner,
          repoName,
          pull_request.head.sha,
          {
            detailsUrl,
            output: {
              title: 'Kilo Code Review queued',
              summary: 'Waiting for a review slot...',
            },
          },
          appType,
          integration.id,
          purpose,
          clientScope
        );
        await updateCheckRunId(reviewId, checkRunId);
        logExceptInTest(
          `Created check run ${checkRunId} for ${repository.full_name}#${pull_request.number}`
        );
      } catch (checkRunError) {
        // Non-blocking — the review still proceeds even if the check run fails
        // (e.g. the app may not yet have the checks:write permission)
        logExceptInTest('Failed to create check run:', checkRunError);
        // If we created the check run on GitHub but failed to persist its ID,
        // cancel it so it doesn't block merging on repos with required checks.
        if (checkRunId !== undefined) {
          try {
            await updateCheckRun(
              integration.platform_installation_id as string,
              repoOwner,
              repoName,
              checkRunId,
              { status: 'completed', conclusion: 'cancelled' },
              appType
            );
            logExceptInTest(
              `Cancelled orphaned check run ${checkRunId} for ${repository.full_name}#${pull_request.number}`
            );
          } catch (cancelError) {
            logExceptInTest('Failed to cancel orphaned check run:', cancelError);
          }
        }
      }
    })();

    const addEyesReaction = (async () => {
      try {
        await addReactionToPR(
          integration.platform_installation_id as string,
          repoOwner,
          repoName,
          pull_request.number,
          'eyes',
          appType,
          integration.id,
          purpose,
          clientScope
        );
        logExceptInTest(`Added eyes reaction to ${repository.full_name}#${pull_request.number}`);
      } catch (reactionError) {
        // Non-blocking - log but don't fail the review
        logExceptInTest('Failed to add eyes reaction:', reactionError);
      }
    })();

    await Promise.all([createCheck, addEyesReaction]);

    // Review is created with status='pending' and dispatch will pick it up if slots available
    try {
      const dispatchResult = await tryDispatchPendingReviews(owner);

      logExceptInTest(`Dispatch attempt for ${repository.full_name}#${pull_request.number}`, {
        reviewId,
        dispatched: dispatchResult.dispatched,
        notDispatched: dispatchResult.notDispatched,
        activeCount: dispatchResult.activeCount,
      });
    } catch (dispatchError) {
      logExceptInTest('Error during dispatch:', dispatchError);
      captureException(dispatchError, {
        tags: { source: 'pull_request_webhook_dispatch' },
        extra: {
          reviewId,
          repository: repository.full_name,
          prNumber: pull_request.number,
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
    logExceptInTest('Error processing code review:', error);
    captureException(error, {
      tags: { source: 'pull_request_webhook' },
      extra: {
        repository: repository.full_name,
        prNumber: pull_request.number,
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

type IncomingHeadVerdict = 'current' | 'stale' | 'unknown';

function githubResponseStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

/**
 * Asks GitHub which commit the pull request is on. Only a confirmed mismatch
 * makes a delivery stale; any failure to read the head is reported as unknown
 * so the caller refuses to cancel or create and GitHub can retry the delivery.
 */
async function confirmIncomingHead(args: {
  integration: PlatformIntegration;
  repositoryFullName: string;
  prNumber: number;
  incomingHeadSha: string;
}): Promise<IncomingHeadVerdict> {
  const [repoOwner, repoName] = args.repositoryFullName.split('/');
  const installationId = args.integration.platform_installation_id;
  if (!repoOwner || !repoName || !installationId) return 'unknown';

  try {
    const currentHead = await getPRHeadCommit(
      installationId,
      repoOwner,
      repoName,
      args.prNumber,
      args.integration.github_app_type ?? 'standard'
    );
    return currentHead.toLowerCase() === args.incomingHeadSha.toLowerCase() ? 'current' : 'stale';
  } catch (error) {
    logExceptInTest('github.review_webhook_head_unconfirmed', {
      event: 'github.review_webhook_head_unconfirmed',
      app_type: args.integration.github_app_type ?? 'standard',
      provider_status: githubResponseStatus(error),
    });
    return 'unknown';
  }
}

/**
 * Cancels active reviews at another commit only after GitHub confirms the
 * incoming delivery still names the pull request's current head. Without that
 * confirmation an out-of-order delivery could cancel the review of the commit
 * the pull request is on.
 */
async function supersedeOtherHeadReviews(args: {
  scope: ReviewScope;
  incomingHeadSha: string;
  integration: PlatformIntegration;
  repositoryFullName: string;
}): Promise<
  | { kind: 'none' }
  | { kind: 'stale' }
  | { kind: 'unknown' }
  | { kind: 'cancelled'; rows: CancelledReviewRow[] }
> {
  const activeReviewIds = await findActiveReviewsForPR(args.scope, args.incomingHeadSha);
  if (activeReviewIds.length === 0) return { kind: 'none' };

  const verdict = await confirmIncomingHead({
    integration: args.integration,
    repositoryFullName: args.repositoryFullName,
    prNumber: args.scope.prNumber,
    incomingHeadSha: args.incomingHeadSha,
  });
  if (verdict === 'stale') return { kind: 'stale' };
  if (verdict === 'unknown') return { kind: 'unknown' };

  const rows = await cancelSupersededReviewsForPR(args.scope, args.incomingHeadSha);
  return rows.length === 0 ? { kind: 'none' } : { kind: 'cancelled', rows };
}

function countCancelledReviews(cancelledReviews: readonly CancelledReviewRow[]) {
  return {
    pending: cancelledReviews.filter(review => review.prevStatus === 'pending').length,
    queued: cancelledReviews.filter(review => review.prevStatus === 'queued').length,
    running: cancelledReviews.filter(review => review.prevStatus === 'running').length,
  };
}

/**
 * Stops the worker and resolves the check run of reviews that were already
 * cancelled in the database. Both are best-effort: the review row is terminal,
 * so a provider failure must not fail the webhook.
 */
async function cancelReviewWorkersAndCheckRuns(args: {
  cancelledReviews: readonly CancelledReviewRow[];
  integration: PlatformIntegration;
  repositoryFullName: string;
  prNumber: number;
  appType: GitHubAppType;
}): Promise<void> {
  await Promise.allSettled(
    args.cancelledReviews
      .filter(review => review.prevStatus !== 'pending')
      .map(async review => {
        try {
          const response = await codeReviewWorkerClient.cancelReview(
            review.id,
            CODE_REVIEW_CANCELLATION_MESSAGES.supersededByNewPush,
            review.latestActiveAttemptId ?? undefined,
            'superseded'
          );

          if (!response.success) {
            addBreadcrumb({
              category: 'code-review.cancel',
              level: 'info',
              message: 'Worker cancel returned success=false for superseded review',
              data: {
                reviewId: review.id,
                prevStatus: review.prevStatus,
                repo: args.repositoryFullName,
                prNumber: args.prNumber,
              },
            });
          }
        } catch (error) {
          logExceptInTest(`Failed to interrupt review ${review.id}:`, error);
        }
      })
  );

  const [repoOwner, repoName] = args.repositoryFullName.split('/');
  await Promise.allSettled(
    args.cancelledReviews
      .filter(review => review.checkRunId != null && review.platform === 'github')
      .map(async review => {
        try {
          await updateCheckRun(
            args.integration.platform_installation_id as string,
            repoOwner,
            repoName,
            review.checkRunId as number,
            {
              status: 'completed',
              conclusion: 'cancelled',
              output: {
                title: 'Kilo Code Review superseded',
                summary: 'A newer commit was pushed; this review was cancelled.',
              },
            },
            args.appType
          );
        } catch (error) {
          logExceptInTest(`Failed to cancel old check run ${review.checkRunId}:`, error);
        }
      })
  );
}

/**
 * The review that covers the content a merge commit carries, or null when none
 * does. A read failure answers null, so an unreadable history reviews the head
 * instead of skipping it.
 */
async function coveringReviewFor(
  scope: ReviewScope,
  headShas: readonly string[]
): Promise<CoveringReview | null> {
  try {
    return await findReviewCoveringHeads(scope, headShas);
  } catch (error) {
    logExceptInTest('Failed to read reviews of the merge head content:', error);
    return null;
  }
}

/**
 * A finished review of the same content leaves no check run on this head, so
 * branch protection that requires the Kilo check stays blocked here. Create the
 * head's check run with the verdict the review finished with, so the gate on the
 * merge head matches the gate on the content it carries. A verdict that cannot
 * be read is logged and leaves the head without a run instead of inventing one.
 */
async function gateMergeHeadFromCoveringReview(args: {
  appType: GitHubAppType;
  baseOwner: string;
  baseRepoName: string;
  coveringReview: Readonly<{ checkRunId: number | null; headSha: string; id: string }>;
  headSha: string;
  installationId: string;
}): Promise<void> {
  if (args.appType === 'lite' || args.coveringReview.checkRunId === null) {
    return;
  }
  const conclusion = await getCheckRunConclusion(
    args.installationId,
    args.baseOwner,
    args.baseRepoName,
    args.coveringReview.checkRunId,
    args.appType
  );
  if (conclusion === undefined) {
    logExceptInTest('No verdict to carry to the merge-commit head:', {
      head_sha: args.headSha,
      review_id: args.coveringReview.id,
      reviewed_sha: args.coveringReview.headSha,
    });
    return;
  }
  try {
    // The Kilo check on this head may already carry the covering verdict: the
    // webhook delivered this synchronization once, a recovery sweep ran here
    // before, or a previous pass created the run. Gate the head once; a second
    // run with the same conclusion adds noise, not coverage. A lookup failure
    // reads as "no run" and the create below answers 422 on the decided run.
    const existingRunId = await findLatestCheckRunId(
      args.installationId,
      args.baseOwner,
      args.baseRepoName,
      args.headSha,
      args.appType
    );
    if (existingRunId !== undefined) {
      logExceptInTest('Merge-commit head already carries the Kilo check:', {
        head_sha: args.headSha,
        check_run_id: existingRunId,
      });
      return;
    }

    await createCheckRun(
      args.installationId,
      args.baseOwner,
      args.baseRepoName,
      args.headSha,
      {
        conclusion,
        detailsUrl: `${APP_URL}/code-reviews/${args.coveringReview.id}`,
        output: {
          title: 'Kilo Code Review',
          summary: `Reviewed at ${args.coveringReview.headSha.substring(0, 7)}; this head merges no new branch content.`,
        },
      },
      args.appType
    );
  } catch (error) {
    logExceptInTest('Failed to create the merge-commit check run:', error);
  }
}

/**
 * When a merge-commit synchronize arrives and we bail out to preserve the
 * in-flight review, the review is still pinned to the previous SHA's check
 * run. GitHub branch protection evaluates against the current HEAD, so the
 * required Kilo check would never appear on the merge commit. This helper
 * creates a fresh check run on the new HEAD and moves the review record
 * onto it, so the completion callback updates the visible gate. Best-effort:
 * any failure is logged but does not fail the webhook.
 */
async function migrateInFlightReviewsToMergeCommitHead(args: {
  newHeadSha: string;
  integrationId: string;
  installationId: string;
  // Owner/name of the *base* repo (where branch protection lives and the
  // GitHub App is installed). Fork PRs must not create check runs in the
  // contributor's fork — that repo often has no app installation, and
  // branch protection on the base wouldn't see the run anyway.
  baseOwner: string;
  baseRepoName: string;
  appType: GitHubAppType;
  reviewScope: ReviewScope;
}) {
  if (args.appType === 'lite') return;

  try {
    const activeReviewIds = await findActiveReviewsForPR(args.reviewScope, args.newHeadSha);
    if (activeReviewIds.length === 0) return;

    // In practice a PR has at most one active review at a time; migrate the
    // first one to the new SHA. Any extras stay pinned to their old SHAs
    // and will be cancelled on the next non-merge push.
    const [reviewId] = activeReviewIds;
    const detailsUrl = `${APP_URL}/code-reviews/${reviewId}`;

    let newCheckRunId: number | undefined;
    try {
      newCheckRunId = await createCheckRun(
        args.installationId,
        args.baseOwner,
        args.baseRepoName,
        args.newHeadSha,
        {
          detailsUrl,
          output: {
            title: 'Kilo Code Review in progress',
            summary: 'Continuing the review from the previous commit.',
          },
        },
        args.appType
      );
      await updateReviewHeadShaAndCheckRun(reviewId, args.newHeadSha, newCheckRunId);
      logExceptInTest(
        `Migrated review ${reviewId} to merge-commit head ${args.newHeadSha} (check run ${newCheckRunId})`
      );
    } catch (migrateError) {
      logExceptInTest('Failed to migrate in-flight review onto merge commit head:', migrateError);
      // If we created the new check run on GitHub but could not persist
      // the migration, cancel the new run so it does not stay 'queued'
      // forever and block branch-protection gating.
      if (newCheckRunId !== undefined) {
        try {
          await updateCheckRun(
            args.installationId,
            args.baseOwner,
            args.baseRepoName,
            newCheckRunId,
            { status: 'completed', conclusion: 'cancelled' },
            args.appType
          );
        } catch (cancelError) {
          logExceptInTest('Failed to cancel orphaned merge-commit check run:', cancelError);
        }
      }
    }
  } catch (lookupError) {
    logExceptInTest('Failed to find active reviews for merge-commit migration:', lookupError);
  }
}

export async function handlePullRequest(
  payload: PullRequestPayload,
  integration: PlatformIntegration
) {
  const { action } = payload;

  if (PULL_REQUEST_CODE_REVIEW_ACTIONS.has(action)) {
    return handlePullRequestCodeReview(payload, integration);
  }
  return NextResponse.json({ message: 'Event received' }, { status: 200 });
}
