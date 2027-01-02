import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const mockCaptureMessage = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: (...args: unknown[]) => mockCaptureMessage(...args),
}));

import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_configs,
  analytics_event_outbox,
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  kilocode_users,
  microdollar_usage,
  microdollar_usage_metadata,
  operation_ledgers,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { and, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { User } from '@kilocode/db/schema';
import type { CodeReviewCouncilResult, ManualCodeReviewConfig } from '@kilocode/db/schema-types';
import { CodeReviewPublicationStatus } from '@kilocode/db/schema-types';
import {
  bitbucketCodeReviewerLifecycleLockKey,
  cancelActiveCodeReviewsById,
  cancelActiveCodeReviewsForIntegration,
  cancelCodeReview,
  cancelSupersededReviewsForPR,
  codeReviewInsertConflict,
  createCodeReview,
  createCodeReviewIfAbsent,
  CodeReviewActivePublisherConflictError,
  createVerifiedGitLabWebhookReview,
  createCodeReviewIfAbsentInTransaction,
  createCodeReviewAttempt,
  disableBitbucketCodeReviewerForIntegration,
  createInfraRetryAttemptIfMissing,
  ensureCurrentCodeReviewAttemptFromReview,
  findActiveReviewsForPR,
  findExistingReview,
  findReviewCoveringHeads,
  getCodeReviewAttemptForReview,
  getCodeReviewCallbackContext,
  getCodeReviewCouncilResult,
  getSessionUsageFromBilling,
  listCodeReviewAttempts,
  listCodeReviews,
  supersedeActivePublisherAndCreateReview,
  updateCodeReviewAttemptForCallback,
  updateCodeReviewAttemptAndStatusIfNonTerminal,
  transitionCodeReviewCallback,
  findPreviousCompletedReview,
  updateCodeReviewStatus,
  updateCodeReviewStatusIfNonTerminal,
  updateCodeReviewStatusIfNonTerminalForCompletion,
  backfillCodeReviewUsage,
  resetCodeReviewForRetry,
  failReservedQueuedReview,
  updatePreviousReviewSummary,
  recordCodeReviewAttemptPublicationStatus,
  recordGitLabRunningStatus,
  claimCodeReviewAttemptPublicationOutcome,
  getCodeReviewAttemptPublicationStatus,
  failCodeReviewAttemptAndParentForMissingPublication,
  settleCancelledReviews,
} from './code-reviews';

const REPO = `test-org/session-continuation-${Date.now()}`;
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

async function measureQueryCount<T>(
  action: () => Promise<T>
): Promise<{ result: T; queryCount: number }> {
  const querySpy = jest.spyOn(Client.prototype, 'query');
  try {
    querySpy.mockClear();
    const result = await action();
    return { result, queryCount: querySpy.mock.calls.length };
  } finally {
    querySpy.mockRestore();
  }
}

describe('review identity', () => {
  let firstUser: User;
  let secondUser: User;
  let firstIntegrationId: string;
  let secondIntegrationId: string;
  let alternateFirstUserIntegrationId: string;
  let firstGitLabIntegrationId: string;
  let secondGitLabIntegrationId: string;
  let bitbucketIntegrationId: string;
  let organizationId: string;
  let organizationIntegrationId: string;
  const createdReviewIds: string[] = [];

  beforeAll(async () => {
    [firstUser, secondUser] = await Promise.all([insertTestUser(), insertTestUser()]);
    const integrations = await db
      .insert(platform_integrations)
      .values(
        [firstUser, secondUser, firstUser].map((user, index) => ({
          owned_by_user_id: user.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `review-identity-${Date.now()}-${index}`,
          platform_account_id: `review-identity-${index}`,
          platform_account_login: `review-identity-${index}`,
          repository_access: 'all',
          integration_status: 'active',
        }))
      )
      .returning({ id: platform_integrations.id });
    if (!integrations[0] || !integrations[1] || !integrations[2]) {
      throw new Error('Expected review identity integrations');
    }
    firstIntegrationId = integrations[0].id;
    secondIntegrationId = integrations[1].id;
    alternateFirstUserIntegrationId = integrations[2].id;
    const gitLabIntegrations = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_user_id: firstUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `review-identity-gitlab-a-${Date.now()}`,
          platform_account_id: 'review-identity-gitlab-a',
          platform_account_login: 'review-identity-gitlab-a',
          repository_access: 'all',
          integration_status: 'active',
          metadata: { gitlab_instance_url: 'https://gitlab-a.example.com' },
        },
        {
          owned_by_user_id: firstUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `review-identity-gitlab-b-${Date.now()}`,
          platform_account_id: 'review-identity-gitlab-b',
          platform_account_login: 'review-identity-gitlab-b',
          repository_access: 'all',
          integration_status: 'active',
          metadata: { gitlab_instance_url: 'https://gitlab-b.example.com' },
        },
      ])
      .returning({ id: platform_integrations.id });
    if (!gitLabIntegrations[0] || !gitLabIntegrations[1]) {
      throw new Error('Expected review identity GitLab integrations');
    }
    firstGitLabIntegrationId = gitLabIntegrations[0].id;
    secondGitLabIntegrationId = gitLabIntegrations[1].id;
    const [bitbucketIntegration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: firstUser.id,
        platform: 'bitbucket',
        integration_type: 'oauth',
        platform_installation_id: `review-identity-bitbucket-${Date.now()}`,
        platform_account_id: 'review-identity-bitbucket',
        platform_account_login: 'review-identity-bitbucket',
        repository_access: 'selected',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!bitbucketIntegration) {
      throw new Error('Expected Bitbucket review identity integration');
    }
    bitbucketIntegrationId = bitbucketIntegration.id;

    const [organization] = await db
      .insert(organizations)
      .values({ name: `Review identity ${Date.now()}` })
      .returning({ id: organizations.id });
    if (!organization) {
      throw new Error('Expected review identity organization');
    }
    organizationId = organization.id;
    const [organizationIntegration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_organization_id: organization.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `review-identity-org-${Date.now()}`,
        platform_account_id: 'review-identity-org',
        platform_account_login: 'review-identity-org',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!organizationIntegration) {
      throw new Error('Expected organization review identity integration');
    }
    organizationIntegrationId = organizationIntegration.id;
  });

  afterAll(async () => {
    if (createdReviewIds.length > 0) {
      await db
        .delete(cloud_agent_code_reviews)
        .where(inArray(cloud_agent_code_reviews.id, createdReviewIds));
    }
    await db
      .delete(platform_integrations)
      .where(
        inArray(platform_integrations.id, [
          firstIntegrationId,
          secondIntegrationId,
          alternateFirstUserIntegrationId,
          firstGitLabIntegrationId,
          secondGitLabIntegrationId,
          bitbucketIntegrationId,
          organizationIntegrationId,
        ])
      );
    await db.delete(organizations).where(eq(organizations.id, organizationId));
    await db
      .delete(kilocode_users)
      .where(inArray(kilocode_users.id, [firstUser.id, secondUser.id]));
  });

  it('keeps active review uniqueness scoped to the same integration, repo, and PR', async () => {
    const sharedRepo = `${REPO}-shared-repository`;
    const createForIntegration = async (user: User, platformIntegrationId: string) => {
      const id = await createCodeReview({
        owner: { type: 'user', id: user.id, userId: user.id },
        platformIntegrationId,
        repoFullName: sharedRepo,
        prNumber: 17,
        prUrl: `https://github.com/${sharedRepo}/pull/17`,
        prTitle: 'shared review identity',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: 'feature/shared',
        headSha: sha('shared-head-sha'),
        platform: 'github',
      });
      createdReviewIds.push(id);
      return id;
    };

    const firstReviewId = await createForIntegration(firstUser, firstIntegrationId);
    await expect(createForIntegration(firstUser, firstIntegrationId)).rejects.toThrow();
    const secondReviewId = await createForIntegration(secondUser, secondIntegrationId);

    expect(firstReviewId).toEqual(expect.any(String));
    expect(secondReviewId).toEqual(expect.any(String));
  });

  it('returns the existing review when idempotent creation hits the same integration scope', async () => {
    const repoFullName = `${REPO}-idempotent-integration-conflict`;
    const existingReviewId = await createCodeReview({
      owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName,
      prNumber: 19,
      prUrl: `https://github.com/${repoFullName}/pull/19`,
      prTitle: 'idempotent integration conflict',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/idempotent-integration-conflict',
      headSha: sha('idempotent-integration-conflict-head-sha'),
      platform: 'github',
    });
    createdReviewIds.push(existingReviewId);

    const result = await db.transaction(tx =>
      createCodeReviewIfAbsentInTransaction(
        tx,
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platform: 'github',
          repoFullName,
          prNumber: 19,
        },
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platformIntegrationId: firstIntegrationId,
          repoFullName,
          prNumber: 19,
          prUrl: `https://github.com/${repoFullName}/pull/19`,
          prTitle: 'idempotent integration conflict',
          prAuthor: 'octocat',
          baseRef: 'main',
          headRef: 'feature/idempotent-integration-conflict',
          headSha: sha('idempotent-integration-conflict-head-sha'),
          platform: 'github',
        }
      )
    );

    expect(result).toEqual({ reviewId: existingReviewId, created: false });
  });

  it('resolves two concurrent creates at the same head SHA to one review', async () => {
    const repoFullName = `${REPO}-concurrent-idempotent-create`;
    const headSha = sha('concurrent-idempotent-create-head-sha');
    const owner = { type: 'user' as const, id: firstUser.id, userId: firstUser.id };
    const scope = {
      owner,
      platform: 'github' as const,
      repoFullName,
      prNumber: 21,
      platformIntegrationId: firstIntegrationId,
    };
    const params = {
      owner,
      platformIntegrationId: firstIntegrationId,
      repoFullName,
      prNumber: 21,
      prUrl: `https://github.com/${repoFullName}/pull/21`,
      prTitle: 'concurrent idempotent create',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/concurrent-idempotent-create',
      headSha,
      platform: 'github' as const,
      triggerSource: 'webhook' as const,
    };

    const [first, second] = await Promise.all([
      createCodeReviewIfAbsent(scope, params),
      createCodeReviewIfAbsent(scope, params),
    ]);

    expect(first.reviewId).toBe(second.reviewId);
    expect([first.created, second.created].sort()).toEqual([false, true]);

    const rows = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.repo_full_name, repoFullName),
          eq(cloud_agent_code_reviews.head_sha, headSha)
        )
      );
    expect(rows).toHaveLength(1);

    createdReviewIds.push(first.reviewId);
  });

  it('classifies review insert conflicts by constraint and leaves other failures to the caller', () => {
    expect(
      codeReviewInsertConflict({
        cause: {
          code: '23505',
          constraint: 'UQ_code_reviews_active_publisher_instance',
        },
      })
    ).toBe('active-publisher');
    expect(
      codeReviewInsertConflict({
        cause: {
          code: '23505',
          constraint: 'UQ_code_reviews_webhook_integration_repo_pr_sha_identity',
        },
      })
    ).toBe('same-head');
    expect(
      codeReviewInsertConflict({
        cause: {
          code: '23505',
          constraint: 'UQ_cloud_agent_code_reviews_user_manual_operation_key',
        },
      })
    ).toBeNull();
    expect(codeReviewInsertConflict({ cause: { code: '40P01' } })).toBeNull();
    expect(codeReviewInsertConflict(new Error('connection reset'))).toBeNull();
  });

  it('reports an active publisher at another head and retries it atomically', async () => {
    const repoFullName = `${REPO}-active-publisher-different-head`;
    const owner = { type: 'user' as const, id: firstUser.id, userId: firstUser.id };
    const scope = {
      owner,
      platform: 'github' as const,
      repoFullName,
      prNumber: 31,
      platformIntegrationId: firstIntegrationId,
    };
    const params = (headSha: string) => ({
      owner,
      platformIntegrationId: firstIntegrationId,
      repoFullName,
      prNumber: 31,
      prUrl: `https://github.com/${repoFullName}/pull/31`,
      prTitle: 'active publisher conflict',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/active-publisher',
      headSha,
      platform: 'github' as const,
      triggerSource: 'webhook' as const,
    });

    const firstReviewId = await createCodeReview(params(sha('head-a')));
    createdReviewIds.push(firstReviewId);

    await expect(createCodeReviewIfAbsent(scope, params(sha('head-b')))).rejects.toBeInstanceOf(
      CodeReviewActivePublisherConflictError
    );

    const retried = await supersedeActivePublisherAndCreateReview({
      scope,
      params: params(sha('head-b')),
      blockerId: firstReviewId,
    });
    expect(retried.kind).toBe('created');
    if (retried.kind !== 'created') throw new Error('expected a created review');
    createdReviewIds.push(retried.reviewId);
    expect(retried.cancelled.map(row => row.id)).toEqual([firstReviewId]);

    const [firstRow] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, firstReviewId));
    expect(firstRow).toMatchObject({ status: 'cancelled', terminalReason: 'superseded' });

    const [secondRow] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, retried.reviewId));
    expect(secondRow?.status).toBe('pending');
    expect(await findActiveReviewsForPR(scope, sha('head-a'))).toEqual([retried.reviewId]);
  });

  it('keeps retry contention typed when the observed blocker no longer matches', async () => {
    const repoFullName = `${REPO}-retry-contention`;
    const owner = { type: 'user' as const, id: firstUser.id, userId: firstUser.id };
    const scope = {
      owner,
      platform: 'github' as const,
      repoFullName,
      prNumber: 32,
      platformIntegrationId: firstIntegrationId,
    };
    const params = (headSha: string) => ({
      owner,
      platformIntegrationId: firstIntegrationId,
      repoFullName,
      prNumber: 32,
      prUrl: `https://github.com/${repoFullName}/pull/32`,
      prTitle: 'retry contention',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/retry-contention',
      headSha,
      platform: 'github' as const,
      triggerSource: 'webhook' as const,
    });

    const blockerReviewId = await createCodeReview(params(sha('head-a')));
    createdReviewIds.push(blockerReviewId);

    await expect(
      supersedeActivePublisherAndCreateReview({
        scope,
        params: params(sha('head-b')),
        // The observed blocker was not this row, so the cancellation matches
        // nothing and the retry hits the surviving active publisher.
        blockerId: crypto.randomUUID(),
      })
    ).rejects.toBeInstanceOf(CodeReviewActivePublisherConflictError);

    const [blockerRow] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, blockerReviewId));
    expect(blockerRow?.status).toBe('pending');
  });

  it('resolves the conflict winner only within the requesting review scope', async () => {
    const repoFullName = `${REPO}-scope-mismatch-conflict`;
    const headSha = sha('scope-mismatch-conflict-head-sha');
    const [existingRow] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: secondUser.id,
        platform_integration_id: secondIntegrationId,
        repo_full_name: repoFullName,
        pr_number: 27,
        pr_url: `https://github.com/${repoFullName}/pull/27`,
        pr_title: 'scope mismatch conflict',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/scope-mismatch-conflict',
        head_sha: headSha,
        platform: 'github',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    createdReviewIds.push(existingRow.id);

    const scope = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platform: 'github' as const,
      repoFullName,
      prNumber: 27,
      platformIntegrationId: secondIntegrationId,
    };
    const params = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: secondIntegrationId,
      repoFullName,
      prNumber: 27,
      prUrl: `https://github.com/${repoFullName}/pull/27`,
      prTitle: 'scope mismatch conflict',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/scope-mismatch-conflict',
      headSha,
      platform: 'github' as const,
      triggerSource: 'webhook' as const,
    };

    await expect(
      db.transaction(tx => createCodeReviewIfAbsentInTransaction(tx, scope, params))
    ).rejects.toThrow('Code review conflict winner not found');

    await expect(
      db.transaction(tx =>
        createCodeReviewIfAbsentInTransaction(
          tx,
          { ...scope, owner: { type: 'user', id: secondUser.id, userId: secondUser.id } },
          { ...params, owner: { type: 'user', id: secondUser.id, userId: secondUser.id } }
        )
      )
    ).resolves.toEqual({ reviewId: existingRow.id, created: false });
  });

  it('reuses the same-owner manual provider review at the same head SHA', async () => {
    const repoFullName = `${REPO}-manual-provider-conflict`;
    const headSha = sha('manual-provider-conflict-head-sha');
    const manualConfig: ManualCodeReviewConfig = {
      agentConfig: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'anthropic/claude-sonnet-4.6',
      },
      instructions: null,
      outputMode: 'provider',
    };
    const [manualRow] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: firstUser.id,
        platform_integration_id: firstIntegrationId,
        repo_full_name: repoFullName,
        pr_number: 28,
        pr_url: `https://github.com/${repoFullName}/pull/28`,
        pr_title: 'manual provider conflict',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/manual-provider-conflict',
        head_sha: headSha,
        platform: 'github',
        manual_config: manualConfig,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    createdReviewIds.push(manualRow.id);

    const result = await db.transaction(tx =>
      createCodeReviewIfAbsentInTransaction(
        tx,
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platform: 'github',
          repoFullName,
          prNumber: 28,
          platformIntegrationId: firstIntegrationId,
        },
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platformIntegrationId: firstIntegrationId,
          repoFullName,
          prNumber: 28,
          prUrl: `https://github.com/${repoFullName}/pull/28`,
          prTitle: 'manual provider conflict',
          prAuthor: 'octocat',
          baseRef: 'main',
          headRef: 'feature/manual-provider-conflict',
          headSha,
          platform: 'github',
          triggerSource: 'webhook',
        }
      )
    );

    expect(result).toEqual({ reviewId: manualRow.id, created: false });
  });

  it('rejects duplicate reviews in the same organization scope', async () => {
    const params = {
      owner: { type: 'org' as const, id: organizationId, userId: firstUser.id },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `${REPO}-organization-duplicate`,
      prNumber: 22,
      prUrl: `https://github.com/${REPO}-organization-duplicate/pull/22`,
      prTitle: 'organization duplicate identity',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/organization-duplicate',
      headSha: sha('organization-duplicate-head-sha'),
      platform: 'github' as const,
    };
    const reviewId = await createCodeReview(params);
    createdReviewIds.push(reviewId);

    await expect(createCodeReview(params)).rejects.toThrow();
  });

  it('rejects duplicate reviews for the same integration and allows separate reviews across integrations', async () => {
    const params = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName: `${REPO}-cross-integration-duplicate`,
      prNumber: 23,
      prUrl: `https://github.com/${REPO}-cross-integration-duplicate/pull/23`,
      prTitle: 'cross integration duplicate identity',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/cross-integration-duplicate',
      headSha: sha('cross-integration-duplicate-head-sha'),
      platform: 'github' as const,
    };
    const reviewId = await createCodeReview(params);
    createdReviewIds.push(reviewId);

    await expect(createCodeReview(params)).rejects.toThrow();

    const alternateReviewId = await createCodeReview({
      ...params,
      platformIntegrationId: alternateFirstUserIntegrationId,
    });
    createdReviewIds.push(alternateReviewId);

    for (const [platformIntegrationId, expectedId] of [
      [firstIntegrationId, reviewId],
      [alternateFirstUserIntegrationId, alternateReviewId],
    ] as const) {
      const matchingReview = await findExistingReview(
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platform: 'github',
          repoFullName: `${REPO}-cross-integration-duplicate`,
          prNumber: 23,
          platformIntegrationId,
        },
        sha('cross-integration-duplicate-head-sha')
      );

      expect(matchingReview?.id).toBe(expectedId);
    }
  });

  it('covers heads only for reviews that finished or are in flight in the same scope', async () => {
    const params = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName: `${REPO}-covering-heads`,
      prNumber: 25,
      prUrl: `https://github.com/${REPO}-covering-heads/pull/25`,
      prTitle: 'covering heads',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/covering-heads',
      headSha: sha('covering-heads-content-sha'),
      platform: 'github' as const,
    };
    const reviewId = await createCodeReview(params);
    createdReviewIds.push(reviewId);

    const scope = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platform: 'github' as const,
      repoFullName: params.repoFullName,
      prNumber: params.prNumber,
      platformIntegrationId: firstIntegrationId,
    };

    // A head it holds covers it only while the review can still stand for the content.
    expect(
      await findReviewCoveringHeads(scope, [
        sha('other-head-sha'),
        sha('covering-heads-content-sha'),
      ])
    ).toEqual({
      checkRunId: null,
      headSha: sha('covering-heads-content-sha'),
      id: reviewId,
      status: 'pending',
    });

    await updateCodeReviewStatus(reviewId, 'cancelled');

    expect(await findReviewCoveringHeads(scope, [sha('covering-heads-content-sha')])).toBeNull();
    expect(
      await findReviewCoveringHeads(
        { ...scope, platformIntegrationId: alternateFirstUserIntegrationId },
        [sha('covering-heads-content-sha')]
      )
    ).toBeNull();
    expect(await findReviewCoveringHeads(scope, [])).toBeNull();
  });

  it('scopes GitLab active review uniqueness to the integration; separate instances are independent', async () => {
    const sharedParams = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      repoFullName: `${REPO}-gitlab-instance-scope`,
      prNumber: 24,
      prUrl: `https://gitlab-a.example.com/${REPO}-gitlab-instance-scope/-/merge_requests/24`,
      prTitle: 'GitLab instance scoped identity',
      prAuthor: 'gitlab-user',
      baseRef: 'main',
      headRef: 'feature/gitlab-instance-scope',
      headSha: sha('gitlab-instance-scope-head-sha'),
      platform: 'gitlab' as const,
      platformProjectId: 501,
    };
    const firstReviewId = await createCodeReview({
      ...sharedParams,
      platformIntegrationId: firstGitLabIntegrationId,
    });
    createdReviewIds.push(firstReviewId);

    await expect(
      createCodeReview({
        ...sharedParams,
        platformIntegrationId: firstGitLabIntegrationId,
      })
    ).rejects.toThrow();

    const secondReviewId = await createCodeReview({
      ...sharedParams,
      platformIntegrationId: secondGitLabIntegrationId,
      prUrl: `https://gitlab-b.example.com/${REPO}-gitlab-instance-scope/-/merge_requests/24`,
    });
    createdReviewIds.push(secondReviewId);
  });

  it('isolates GitLab webhook history while admitting only one active publisher', async () => {
    const scope = {
      owner: { type: 'user' as const, id: firstUser.id, userId: firstUser.id },
      platform: 'gitlab' as const,
      platformIntegrationId: firstGitLabIntegrationId,
      repoFullName: `${REPO}-gitlab-reconnect`,
      prNumber: 24,
    };
    const firstIdentity = 'https://gitlab-a.example.com/-/projects/42';
    const secondIdentity = 'https://gitlab-b.example.com/-/projects/42';
    const insert = (
      providerRepositoryId?: string,
      gitLabInstanceUrl: string | null = 'https://gitlab-a.example.com',
      headSha = sha('shared-head')
    ) =>
      createCodeReview({
        ...scope,
        providerRepositoryId,
        gitLabInstanceUrl: gitLabInstanceUrl ?? undefined,
        platformProjectId: 42,
        prUrl: 'https://gitlab.example.com/group/repo/-/merge_requests/24',
        prTitle: 'GitLab repository identity',
        prAuthor: 'gitlab-user',
        baseRef: 'main',
        headRef: 'feature',
        headSha,
      });
    const legacyId = await insert();
    createdReviewIds.push(legacyId);
    await expect(insert(firstIdentity)).rejects.toMatchObject({
      cause: { constraint: 'UQ_code_reviews_active_publisher_instance' },
    });

    const legacy = { ...scope, providerRepositoryId: null };
    expect(await findActiveReviewsForPR(legacy, sha('other-head'))).toEqual([legacyId]);
    await expect(
      createVerifiedGitLabWebhookReview({
        ...scope,
        providerRepositoryId: firstIdentity,
        gitLabInstanceUrl: 'https://gitlab-a.example.com',
        platformProjectId: 99,
        prUrl: 'https://gitlab-a.example.com/group/repo/-/merge_requests/24',
        prTitle: 'GitLab repository identity',
        prAuthor: 'gitlab-user',
        baseRef: 'main',
        headRef: 'feature',
        headSha: sha('verified-head'),
      })
    ).rejects.toMatchObject({ cause: { constraint: 'UQ_code_reviews_active_publisher_instance' } });
    expect(await findActiveReviewsForPR(legacy, sha('other-head'))).toEqual([legacyId]);
    const { reviewId: firstId, cancelled } = await createVerifiedGitLabWebhookReview({
      ...scope,
      providerRepositoryId: firstIdentity,
      gitLabInstanceUrl: 'https://gitlab-a.example.com',
      platformProjectId: 42,
      prUrl: 'https://gitlab-a.example.com/group/repo/-/merge_requests/24',
      prTitle: 'GitLab repository identity',
      prAuthor: 'gitlab-user',
      baseRef: 'main',
      headRef: 'feature',
      headSha: sha('verified-head'),
    });
    expect(cancelled.map(row => row.id)).toEqual([legacyId]);
    const [legacyLedger] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${legacyId}`));
    expect(legacyLedger?.status).toBe('superseded');
    createdReviewIds.push(firstId);
    expect(await cancelSupersededReviewsForPR(legacy, sha('other-head'))).toEqual([]);
    const secondId = await insert(secondIdentity, 'https://gitlab-b.example.com');
    createdReviewIds.push(secondId);
    expect(
      await findExistingReview(
        { ...scope, providerRepositoryId: firstIdentity },
        sha('verified-head')
      )
    ).toMatchObject({ id: firstId, status: 'pending' });
    expect(
      await findExistingReview(
        { ...scope, providerRepositoryId: secondIdentity },
        sha('shared-head')
      )
    ).toMatchObject({ id: secondId, status: 'pending' });
    const historicalId = await insert(undefined, null, sha('historical-head'));
    createdReviewIds.push(historicalId);
    await updateCodeReviewStatus(historicalId, 'failed');
    await expect(resetCodeReviewForRetry(historicalId)).resolves.toEqual({
      outcome: 'reset',
      count: 0,
    });
  });

  it('persists Bitbucket reviews with the immutable provider repository UUID', async () => {
    const providerRepositoryId = '22222222-2222-4222-8222-222222222222';
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: bitbucketIntegrationId,
      repoFullName: 'workspace/repository',
      prNumber: 7,
      prUrl: 'https://bitbucket.org/workspace/repository/pull-requests/7',
      prTitle: 'Bitbucket review identity',
      prAuthor: 'bitbucket-user',
      baseRef: 'main',
      headRef: 'feature/bitbucket',
      headSha: sha('bitbucket-head-sha'),
      platform: 'bitbucket',
      providerRepositoryId,
    });
    createdReviewIds.push(reviewId);

    const [review] = await db
      .select({
        platform: cloud_agent_code_reviews.platform,
        repoFullName: cloud_agent_code_reviews.repo_full_name,
        prAuthorGithubId: cloud_agent_code_reviews.pr_author_github_id,
        providerRepositoryId: cloud_agent_code_reviews.provider_repository_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    expect(review).toEqual({
      platform: 'bitbucket',
      repoFullName: 'workspace/repository',
      prAuthorGithubId: null,
      providerRepositoryId,
    });
  });

  it('finds a duplicate within the exact owner and repository scope', async () => {
    const firstReviewId = await createCodeReview({
      owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName: `${REPO}-exact-duplicate`,
      prNumber: 18,
      prUrl: `https://github.com/${REPO}-exact-duplicate/pull/18`,
      prTitle: 'exact duplicate identity',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/exact-duplicate',
      headSha: sha('exact-duplicate-head-sha'),
      platform: 'github',
    });
    createdReviewIds.push(firstReviewId);

    const matchingReview = await findExistingReview(
      {
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platform: 'github',
        repoFullName: `${REPO}-exact-duplicate`,
        prNumber: 18,
      },
      sha('exact-duplicate-head-sha')
    );
    const otherOwnerReview = await findExistingReview(
      {
        owner: { type: 'user', id: secondUser.id, userId: secondUser.id },
        platform: 'github',
        repoFullName: `${REPO}-exact-duplicate`,
        prNumber: 18,
      },
      sha('exact-duplicate-head-sha')
    );

    expect(matchingReview?.id).toBe(firstReviewId);
    expect(otherOwnerReview).toBeNull();
  });

  it('finds active reviews within the exact owner and repository scope across integrations', async () => {
    const createActiveReview = async (
      user: User,
      platformIntegrationId: string,
      headSha: string
    ) => {
      const id = await createCodeReview({
        owner: { type: 'user', id: user.id, userId: user.id },
        platformIntegrationId,
        repoFullName: `${REPO}-active-scope`,
        prNumber: 20,
        prUrl: `https://github.com/${REPO}-active-scope/pull/20`,
        prTitle: 'active review scope',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: 'feature/active-scope',
        headSha,
        platform: 'github',
      });
      createdReviewIds.push(id);
      return id;
    };
    const matchingReviewId = await createActiveReview(
      firstUser,
      firstIntegrationId,
      sha('active-scope-old-head')
    );
    const alternateIntegrationReviewId = await createActiveReview(
      firstUser,
      alternateFirstUserIntegrationId,
      sha('active-scope-other-integration-head')
    );
    await createActiveReview(secondUser, secondIntegrationId, sha('active-scope-other-owner-head'));

    const activeReviewIds = await findActiveReviewsForPR(
      {
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platform: 'github',
        repoFullName: `${REPO}-active-scope`,
        prNumber: 20,
      },
      sha('active-scope-new-head')
    );

    expect(activeReviewIds).toHaveLength(2);
    expect(activeReviewIds).toEqual(
      expect.arrayContaining([matchingReviewId, alternateIntegrationReviewId])
    );
  });

  it('orders running active reviews before queued and pending fallback reviews', async () => {
    const createActiveReview = async (headSha: string, platformIntegrationId: string) => {
      const id = await createCodeReview({
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platformIntegrationId,
        repoFullName: `${REPO}-active-priority`,
        prNumber: 25,
        prUrl: `https://github.com/${REPO}-active-priority/pull/25`,
        prTitle: 'active review priority',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: 'feature/active-priority',
        headSha,
        platform: 'github',
      });
      createdReviewIds.push(id);
      return id;
    };

    const pendingReviewId = await createActiveReview(
      sha('active-priority-pending-head'),
      firstIntegrationId
    );
    const queuedReviewId = await createActiveReview(
      sha('active-priority-queued-head'),
      alternateFirstUserIntegrationId
    );
    const runningReviewId = await createActiveReview(
      sha('active-priority-running-head'),
      secondIntegrationId
    );
    await updateCodeReviewStatus(queuedReviewId, 'queued');
    await updateCodeReviewStatus(runningReviewId, 'running');

    const activeReviewIds = await findActiveReviewsForPR(
      {
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platform: 'github',
        repoFullName: `${REPO}-active-priority`,
        prNumber: 25,
      },
      sha('active-priority-new-head')
    );

    expect(activeReviewIds).toEqual([runningReviewId, queuedReviewId, pendingReviewId]);
  });

  it('finds previous completed review context within the exact owner, integration and repository scope', async () => {
    const createCompletedReview = async (
      user: User,
      platformIntegrationId: string,
      sessionId: string,
      headSha: string
    ) => {
      const id = await createCodeReview({
        owner: { type: 'user', id: user.id, userId: user.id },
        platformIntegrationId,
        repoFullName: `${REPO}-previous-scope`,
        prNumber: 21,
        prUrl: `https://github.com/${REPO}-previous-scope/pull/21`,
        prTitle: 'previous review scope',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: 'feature/previous-scope',
        headSha,
        platform: 'github',
      });
      createdReviewIds.push(id);
      await updateCodeReviewStatus(id, 'completed', { sessionId });
      return id;
    };
    await createCompletedReview(
      firstUser,
      firstIntegrationId,
      'agent_matching_previous',
      sha('previous-scope-old-head')
    );
    await createCompletedReview(
      firstUser,
      alternateFirstUserIntegrationId,
      'agent_alternate_integration_previous',
      sha('previous-scope-alternate-integration-head')
    );
    await createCompletedReview(
      secondUser,
      secondIntegrationId,
      'agent_other_owner_previous',
      sha('previous-scope-other-owner-head')
    );

    const previousReview = await findPreviousCompletedReview(
      {
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platform: 'github',
        repoFullName: `${REPO}-previous-scope`,
        prNumber: 21,
        platformIntegrationId: firstIntegrationId,
      },
      sha('previous-scope-current-head')
    );

    expect(previousReview).toEqual({
      head_sha: sha('previous-scope-old-head'),
      session_id: 'agent_matching_previous',
    });
  });

  it('supersedes active reviews only for the exact owner scope', async () => {
    const createActiveReview = async (
      user: User,
      platformIntegrationId: string,
      headSha: string
    ) => {
      const id = await createCodeReview({
        owner: { type: 'user', id: user.id, userId: user.id },
        platformIntegrationId,
        repoFullName: `${REPO}-owner-supersession`,
        prNumber: 19,
        prUrl: `https://github.com/${REPO}-owner-supersession/pull/19`,
        prTitle: 'owner-scoped supersession',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: 'feature/owner-supersession',
        headSha,
        platform: 'github',
      });
      createdReviewIds.push(id);
      return id;
    };
    const matchingReviewId = await createActiveReview(
      firstUser,
      firstIntegrationId,
      sha('owner-supersession-old-head')
    );
    const alternateIntegrationReviewId = await createActiveReview(
      firstUser,
      alternateFirstUserIntegrationId,
      sha('owner-supersession-other-integration-head')
    );
    const otherOwnerReviewId = await createActiveReview(
      secondUser,
      secondIntegrationId,
      sha('owner-supersession-other-owner-head')
    );

    const cancelled = await cancelSupersededReviewsForPR(
      {
        owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
        platform: 'github',
        repoFullName: `${REPO}-owner-supersession`,
        prNumber: 19,
      },
      sha('owner-supersession-new-head')
    );

    const [otherOwnerReview] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, otherOwnerReviewId));
    expect(cancelled.map(review => review.id)).toEqual(
      expect.arrayContaining([matchingReviewId, alternateIntegrationReviewId])
    );
    expect(cancelled).toHaveLength(2);
    expect(otherOwnerReview?.status).toBe('pending');
  });

  it('builds a deterministic integration-scoped Bitbucket lifecycle lock key', () => {
    expect(bitbucketCodeReviewerLifecycleLockKey(organizationIntegrationId)).toBe(
      `bitbucket-code-review-lifecycle:${organizationIntegrationId}`
    );
    expect(bitbucketCodeReviewerLifecycleLockKey(organizationIntegrationId)).not.toBe(
      bitbucketCodeReviewerLifecycleLockKey(firstIntegrationId)
    );
  });

  it('atomically disables Bitbucket Code Reviewer and cancels active integration work', async () => {
    await db.insert(agent_configs).values({
      owned_by_organization_id: organizationId,
      agent_type: 'code_review',
      platform: 'bitbucket',
      config: {
        review_style: 'balanced',
        focus_areas: [],
        model_slug: 'test-model',
        repository_selection_mode: 'selected',
        selected_repository_ids: ['22222222-2222-4222-8222-222222222222'],
      },
      is_enabled: true,
      created_by: firstUser.id,
      runtime_state: {
        code_review_action_required: { reason: 'byok_invalid_key' },
        keep_me: { preserved: true },
      },
    });
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId: firstUser.id },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `${REPO}-bitbucket-lifecycle`,
      prNumber: 29,
      prUrl: `https://bitbucket.org/${REPO}-bitbucket-lifecycle/pull-requests/29`,
      prTitle: 'lifecycle disable',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/lifecycle-disable',
      headSha: sha('bitbucket-lifecycle-disable'),
      platform: 'bitbucket',
    });
    createdReviewIds.push(reviewId);
    await updateCodeReviewStatus(reviewId, 'queued');
    const attempt = await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'queued' });

    const cancelled = await disableBitbucketCodeReviewerForIntegration({
      organizationId,
      integrationId: organizationIntegrationId,
    });

    const [config] = await db
      .select({ isEnabled: agent_configs.is_enabled, runtimeState: agent_configs.runtime_state })
      .from(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organizationId),
          eq(agent_configs.platform, 'bitbucket')
        )
      );
    const [review] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    const [storedAttempt] = await db
      .select({ status: cloud_agent_code_review_attempts.status })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id));

    expect(cancelled).toEqual([
      expect.objectContaining({
        id: reviewId,
        prevStatus: 'queued',
        latestActiveAttemptId: attempt.id,
      }),
    ]);
    expect(config?.isEnabled).toBe(false);
    expect(config?.runtimeState).toEqual({ keep_me: { preserved: true } });
    expect(review?.status).toBe('cancelled');
    expect(storedAttempt?.status).toBe('cancelled');

    const [ledgerRow] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledgerRow?.status).toBe('no_op');

    await db
      .delete(agent_configs)
      .where(
        and(
          eq(agent_configs.owned_by_organization_id, organizationId),
          eq(agent_configs.platform, 'bitbucket')
        )
      );
  });

  it('cancels active organization reviews and attempts for one integration', async () => {
    const createOrganizationReview = async (prNumber: number) => {
      const id = await createCodeReview({
        owner: { type: 'org', id: organizationId, userId: firstUser.id },
        platformIntegrationId: organizationIntegrationId,
        repoFullName: `${REPO}-integration-disconnect`,
        prNumber,
        prUrl: `https://github.com/${REPO}-integration-disconnect/pull/${prNumber}`,
        prTitle: 'integration disconnect',
        prAuthor: 'octocat',
        baseRef: 'main',
        headRef: `feature/integration-disconnect-${prNumber}`,
        headSha: sha(`integration-disconnect-${prNumber}`),
        platform: 'github',
      });
      createdReviewIds.push(id);
      return id;
    };
    const pendingReviewId = await createOrganizationReview(30);
    const queuedReviewId = await createOrganizationReview(31);
    const runningReviewId = await createOrganizationReview(32);
    const completedReviewId = await createOrganizationReview(33);
    await updateCodeReviewStatus(queuedReviewId, 'queued');
    await updateCodeReviewStatus(runningReviewId, 'running');
    await updateCodeReviewStatus(completedReviewId, 'completed');
    const queuedAttempt = await createCodeReviewAttempt({
      codeReviewId: queuedReviewId,
      status: 'queued',
    });
    const runningAttempt = await createCodeReviewAttempt({
      codeReviewId: runningReviewId,
      status: 'running',
    });

    const cancelled = await cancelActiveCodeReviewsForIntegration({
      owner: { type: 'org', id: organizationId },
      platform: 'github',
      integrationId: organizationIntegrationId,
    });

    expect(cancelled).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: pendingReviewId, prevStatus: 'pending' }),
        expect.objectContaining({
          id: queuedReviewId,
          prevStatus: 'queued',
          latestActiveAttemptId: queuedAttempt.id,
        }),
        expect.objectContaining({
          id: runningReviewId,
          prevStatus: 'running',
          latestActiveAttemptId: runningAttempt.id,
        }),
      ])
    );
    const reviews = await db
      .select({ id: cloud_agent_code_reviews.id, status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(
        inArray(cloud_agent_code_reviews.id, [
          pendingReviewId,
          queuedReviewId,
          runningReviewId,
          completedReviewId,
        ])
      );
    expect(
      reviews.filter(review => review.id !== completedReviewId).map(review => review.status)
    ).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(reviews.find(review => review.id === completedReviewId)?.status).toBe('completed');
    const attempts = await db
      .select({
        id: cloud_agent_code_review_attempts.id,
        status: cloud_agent_code_review_attempts.status,
        terminalReason: cloud_agent_code_review_attempts.terminal_reason,
        errorMessage: cloud_agent_code_review_attempts.error_message,
      })
      .from(cloud_agent_code_review_attempts)
      .where(inArray(cloud_agent_code_review_attempts.id, [queuedAttempt.id, runningAttempt.id]));
    expect(attempts).toHaveLength(2);
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({
        status: 'cancelled',
        terminalReason: 'user_cancelled',
        errorMessage: 'Platform integration disconnected',
      });
    }
  });

  it('clears a dangling dispatch reservation when cancelling for an integration', async () => {
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId: firstUser.id },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `${REPO}-integration-disconnect-reservation`,
      prNumber: 40,
      prUrl: `https://github.com/${REPO}-integration-disconnect-reservation/pull/40`,
      prTitle: 'integration disconnect reservation',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/integration-disconnect-reservation',
      headSha: sha('integration-disconnect-reservation'),
      platform: 'github',
    });
    createdReviewIds.push(reviewId);
    await updateCodeReviewStatus(reviewId, 'queued');
    await db
      .update(cloud_agent_code_reviews)
      .set({ dispatch_reservation_id: crypto.randomUUID() })
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    const cancelled = await cancelActiveCodeReviewsForIntegration({
      owner: { type: 'org', id: organizationId },
      platform: 'github',
      integrationId: organizationIntegrationId,
    });
    expect(cancelled.map(row => row.id)).toContain(reviewId);

    const [row] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        dispatchReservationId: cloud_agent_code_reviews.dispatch_reservation_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(row).toMatchObject({ status: 'cancelled', dispatchReservationId: null });
  });

  it('cancels active reviews for a user-owned integration', async () => {
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName: `${REPO}-user-integration-disconnect`,
      prNumber: 41,
      prUrl: `https://github.com/${REPO}-user-integration-disconnect/pull/41`,
      prTitle: 'user integration disconnect',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/user-integration-disconnect',
      headSha: sha('user-integration-disconnect'),
      platform: 'github',
    });
    createdReviewIds.push(reviewId);

    const cancelled = await cancelActiveCodeReviewsForIntegration({
      owner: { type: 'user', id: firstUser.id },
      platform: 'github',
      integrationId: firstIntegrationId,
    });
    expect(cancelled.map(row => row.id)).toContain(reviewId);

    const [row] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(row?.status).toBe('cancelled');
  });

  it('settles the admitted ledger row for user-cancelled reviews', async () => {
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId: firstUser.id },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `${REPO}-ledger-user-cancel`,
      prNumber: 36,
      prUrl: `https://github.com/${REPO}-ledger-user-cancel/pull/36`,
      prTitle: 'ledger user cancel settle',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/ledger-user-cancel-settle',
      headSha: sha('ledger-user-cancel-settle-head-sha'),
      platform: 'github',
      triggerSource: 'manual',
    });
    createdReviewIds.push(reviewId);

    const cancelled = await cancelActiveCodeReviewsForIntegration({
      owner: { type: 'org', id: organizationId },
      platform: 'github',
      integrationId: organizationIntegrationId,
    });

    expect(cancelled.map(row => row.id)).toContain(reviewId);
    expect(cancelled.find(row => row.id === reviewId)?.triggerSource).toBe('manual');

    const [ledgerRow] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledgerRow?.status).toBe('no_op');
  });

  it('admits a code_review ledger row with the mapped intent on create', async () => {
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
      platformIntegrationId: firstIntegrationId,
      repoFullName: `${REPO}-ledger-admit`,
      prNumber: 34,
      prUrl: `https://github.com/${REPO}-ledger-admit/pull/34`,
      prTitle: 'ledger admit',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/ledger-admit',
      headSha: sha('ledger-admit-head-sha'),
      platform: 'github',
      triggerSource: 'webhook',
    });
    createdReviewIds.push(reviewId);

    const [ledgerRow] = await db
      .select({
        domain: operation_ledgers.domain,
        operationKey: operation_ledgers.operation_key,
        intent: operation_ledgers.intent,
      })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));

    expect(ledgerRow).toEqual({
      domain: 'code_review',
      operationKey: `review:${reviewId}`,
      intent: 'webhook',
    });
  });

  it('does not admit a code_review ledger row inside the creation transaction', async () => {
    const repoFullName = `${REPO}-ledger-transaction-no-admit`;
    const result = await db.transaction(tx =>
      createCodeReviewIfAbsentInTransaction(
        tx,
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platform: 'github',
          repoFullName,
          prNumber: 35,
        },
        {
          owner: { type: 'user', id: firstUser.id, userId: firstUser.id },
          platformIntegrationId: firstIntegrationId,
          repoFullName,
          prNumber: 35,
          prUrl: `https://github.com/${repoFullName}/pull/35`,
          prTitle: 'ledger transaction no admit',
          prAuthor: 'octocat',
          baseRef: 'main',
          headRef: 'feature/ledger-transaction-no-admit',
          headSha: sha('ledger-transaction-no-admit-head-sha'),
          platform: 'github',
          triggerSource: 'webhook',
        }
      )
    );
    expect(result.created).toBe(true);
    createdReviewIds.push(result.reviewId);

    const ledgerRows = await db
      .select({ id: operation_ledgers.id })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${result.reviewId}`));

    expect(ledgerRows).toHaveLength(0);
  });
});

describe('cancelSupersededReviewsForPR', () => {
  let testUser: User;
  let githubIntegrationId: string;
  let secondGithubIntegrationId: string;
  let thirdGithubIntegrationId: string;
  let gitLabIntegrationId: string;
  const createdReviewIds: string[] = [];
  const repo = `${REPO}-superseded`;

  beforeAll(async () => {
    testUser = await insertTestUser();
    const integrations = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_user_id: testUser.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `supersession-github-${Date.now()}`,
          platform_account_id: 'supersession-github',
          platform_account_login: 'supersession-github',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: testUser.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `supersession-github-2-${Date.now()}`,
          platform_account_id: 'supersession-github-2',
          platform_account_login: 'supersession-github-2',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: testUser.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `supersession-github-3-${Date.now()}`,
          platform_account_id: 'supersession-github-3',
          platform_account_login: 'supersession-github-3',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: testUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `supersession-gitlab-${Date.now()}`,
          platform_account_id: 'supersession-gitlab',
          platform_account_login: 'supersession-gitlab',
          repository_access: 'all',
          integration_status: 'active',
        },
      ])
      .returning({ id: platform_integrations.id, platform: platform_integrations.platform });
    const githubIntegrations = integrations.filter(
      integration => integration.platform === 'github'
    );
    const gitLabIntegration = integrations.find(integration => integration.platform === 'gitlab');
    if (githubIntegrations.length < 3 || !gitLabIntegration) {
      throw new Error('Expected supersession integrations');
    }
    githubIntegrationId = githubIntegrations[0].id;
    secondGithubIntegrationId = githubIntegrations[1].id;
    thirdGithubIntegrationId = githubIntegrations[2].id;
    gitLabIntegrationId = gitLabIntegration.id;
  });

  afterAll(async () => {
    for (const id of createdReviewIds) {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, id));
    }
    await db
      .delete(platform_integrations)
      .where(
        inArray(platform_integrations.id, [
          githubIntegrationId,
          secondGithubIntegrationId,
          thirdGithubIntegrationId,
          gitLabIntegrationId,
        ])
      );
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function createReview({
    headSha,
    prNumber = 42,
    repoFullName = repo,
    platform = 'github' as const,
    platformProjectId,
    platformIntegrationId: overrideIntegrationId,
  }: {
    headSha: string;
    prNumber?: number;
    repoFullName?: string;
    platform?: 'github' | 'gitlab';
    platformProjectId?: number;
    platformIntegrationId?: string;
  }) {
    const platformIntegrationId =
      overrideIntegrationId ?? (platform === 'gitlab' ? gitLabIntegrationId : githubIntegrationId);
    if (platform === 'gitlab') {
      if (platformProjectId === undefined) {
        throw new Error('GitLab review test fixtures require platformProjectId');
      }
    }
    const id = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId,
      repoFullName,
      prNumber,
      prUrl: `https://github.com/${repoFullName}/pull/${prNumber}`,
      prTitle: 'test PR',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: `feature/${headSha}`,
      headSha,
      platform,
      platformProjectId,
    });
    createdReviewIds.push(id);
    return id;
  }

  it('cancels active rows only for the scoped integration and leaves other integrations alone', async () => {
    const pendingId = await createReview({
      headSha: sha('sha-pending'),
      platformIntegrationId: githubIntegrationId,
    });
    const otherIntegrationId = await createReview({
      headSha: sha('sha-other-integration'),
      platformIntegrationId: secondGithubIntegrationId,
    });
    const pendingAttempt = await createCodeReviewAttempt({
      codeReviewId: pendingId,
      status: 'pending',
    });

    const cancelled = await cancelSupersededReviewsForPR(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        repoFullName: repo,
        prNumber: 42,
        platformIntegrationId: githubIntegrationId,
      },
      sha('sha-latest')
    );

    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toEqual(
      expect.objectContaining({
        id: pendingId,
        prevStatus: 'pending',
        headSha: sha('sha-pending'),
        latestActiveAttemptId: pendingAttempt.id,
      })
    );

    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
        errorMessage: cloud_agent_code_reviews.error_message,
        completedAt: cloud_agent_code_reviews.completed_at,
        startedAt: cloud_agent_code_reviews.started_at,
        sessionId: cloud_agent_code_reviews.session_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, repo));

    const cancelledRow = rows.find(row => row.id === pendingId);
    expect(cancelledRow?.status).toBe('cancelled');
    expect(cancelledRow?.terminalReason).toBe('superseded');
    expect(cancelledRow?.errorMessage).toBe('Superseded by new push');
    expect(cancelledRow?.completedAt).not.toBeNull();
    expect(cancelledRow?.startedAt).toBeNull();
    expect(cancelledRow?.sessionId).toBeNull();

    const otherIntegrationRow = rows.find(row => row.id === otherIntegrationId);
    expect(otherIntegrationRow?.status).toBe('pending');
    expect(otherIntegrationRow?.terminalReason).toBeNull();

    await updateCodeReviewStatus(otherIntegrationId, 'cancelled', {
      terminalReason: 'superseded',
      errorMessage: 'Cleaned up by test',
    });

    const attempts = await db
      .select({
        id: cloud_agent_code_review_attempts.id,
        status: cloud_agent_code_review_attempts.status,
        terminalReason: cloud_agent_code_review_attempts.terminal_reason,
        errorMessage: cloud_agent_code_review_attempts.error_message,
        completedAt: cloud_agent_code_review_attempts.completed_at,
      })
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, pendingId));

    expect(attempts).toEqual([
      expect.objectContaining({
        id: pendingAttempt.id,
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Superseded by new push',
        completedAt: expect.any(String),
      }),
    ]);
  });

  it('cancels only named active review IDs', async () => {
    const keptId = await createReview({
      headSha: sha('sha-id-cancel-kept'),
      prNumber: 44,
      platformIntegrationId: githubIntegrationId,
    });
    const queuedDuplicateId = await createReview({
      headSha: sha('sha-id-cancel-queued'),
      prNumber: 44,
      platformIntegrationId: secondGithubIntegrationId,
    });
    const runningDuplicateId = await createReview({
      headSha: sha('sha-id-cancel-running'),
      prNumber: 44,
      platformIntegrationId: thirdGithubIntegrationId,
    });
    const unrelatedId = await createReview({
      headSha: sha('sha-id-cancel-unrelated'),
      prNumber: 45,
    });
    const queuedAttempt = await createCodeReviewAttempt({
      codeReviewId: queuedDuplicateId,
      status: 'queued',
      sessionId: 'session-id-cancel-queued',
    });
    const runningAttempt = await createCodeReviewAttempt({
      codeReviewId: runningDuplicateId,
      status: 'running',
      sessionId: 'session-id-cancel-running',
    });

    await updateCodeReviewStatus(queuedDuplicateId, 'queued', {
      sessionId: 'session-id-cancel-queued',
    });
    await updateCodeReviewStatus(runningDuplicateId, 'running', {
      sessionId: 'session-id-cancel-running',
    });
    await updateCodeReviewStatus(unrelatedId, 'running', {
      sessionId: 'session-id-cancel-unrelated',
    });
    const duplicateReservationId = crypto.randomUUID();
    await db
      .update(cloud_agent_code_reviews)
      .set({ dispatch_reservation_id: duplicateReservationId })
      .where(eq(cloud_agent_code_reviews.id, runningDuplicateId));

    const cancelled = await cancelActiveCodeReviewsById(
      [queuedDuplicateId, runningDuplicateId],
      'Superseded by duplicate merge-commit continuation'
    );

    expect(cancelled).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: queuedDuplicateId,
          prevStatus: 'queued',
          latestActiveAttemptId: queuedAttempt.id,
        }),
        expect.objectContaining({
          id: runningDuplicateId,
          prevStatus: 'running',
          latestActiveAttemptId: runningAttempt.id,
        }),
      ])
    );

    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
        errorMessage: cloud_agent_code_reviews.error_message,
        dispatchReservationId: cloud_agent_code_reviews.dispatch_reservation_id,
      })
      .from(cloud_agent_code_reviews)
      .where(
        inArray(cloud_agent_code_reviews.id, [
          keptId,
          queuedDuplicateId,
          runningDuplicateId,
          unrelatedId,
        ])
      );
    const statusById = new Map(rows.map(row => [row.id, row]));

    expect(statusById.get(keptId)?.status).toBe('pending');
    expect(statusById.get(unrelatedId)?.status).toBe('running');
    expect(statusById.get(queuedDuplicateId)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Superseded by duplicate merge-commit continuation',
      })
    );
    expect(statusById.get(runningDuplicateId)).toEqual(
      expect.objectContaining({
        status: 'cancelled',
        terminalReason: 'superseded',
        errorMessage: 'Superseded by duplicate merge-commit continuation',
        dispatchReservationId: duplicateReservationId,
      })
    );
  });

  it('ignores same-sha, different repo or pr, and already-terminal rows; second call is idempotent', async () => {
    const sameShaId = await createReview({
      headSha: sha('sha-keep'),
      platformIntegrationId: githubIntegrationId,
    });
    const otherPrId = await createReview({ headSha: sha('sha-other-pr'), prNumber: 43 });
    const otherRepoId = await createReview({
      headSha: sha('sha-other-repo'),
      repoFullName: `${repo}-other`,
    });
    const terminalCompletedId = await createReview({
      headSha: sha('sha-completed'),
      platformIntegrationId: secondGithubIntegrationId,
    });
    await updateCodeReviewStatus(terminalCompletedId, 'completed');
    const terminalFailedId = await createReview({
      headSha: sha('sha-failed'),
      platformIntegrationId: secondGithubIntegrationId,
    });
    await updateCodeReviewStatus(terminalFailedId, 'failed', {
      errorMessage: 'failed before cancel',
    });
    const otherPlatformId = await createReview({
      headSha: sha('sha-gitlab'),
      platform: 'gitlab',
      platformProjectId: 999,
    });
    const targetId = await createReview({
      headSha: sha('sha-target'),
      platformIntegrationId: thirdGithubIntegrationId,
    });

    const reviewScope = {
      owner: { type: 'user' as const, id: testUser.id, userId: testUser.id },
      platform: 'github' as const,
      repoFullName: repo,
      prNumber: 42,
    };
    const cancelled = await cancelSupersededReviewsForPR(reviewScope, sha('sha-keep'));
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toEqual(
      expect.objectContaining({
        id: targetId,
        prevStatus: 'pending',
        headSha: sha('sha-target'),
        platform: 'github',
        platformIntegrationId: thirdGithubIntegrationId,
      })
    );

    const cancelledAgain = await cancelSupersededReviewsForPR(reviewScope, sha('sha-keep'));
    expect(cancelledAgain).toEqual([]);

    const rows = await db
      .select({
        id: cloud_agent_code_reviews.id,
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.repo_full_name, repo));

    expect(rows.find(row => row.id === sameShaId)?.status).toBe('pending');
    expect(rows.find(row => row.id === targetId)?.status).toBe('cancelled');
    expect(rows.find(row => row.id === otherPlatformId)?.status).toBe('pending');
    expect(rows.find(row => row.id === otherPrId)?.status).toBe('pending');
    expect(rows.find(row => row.id === terminalCompletedId)?.status).toBe('completed');
    expect(rows.find(row => row.id === terminalFailedId)?.status).toBe('failed');

    const [otherRepoRow] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, otherRepoId))
      .limit(1);
    expect(otherRepoRow?.status).toBe('pending');
  });

  it('settles the admitted ledger row for superseded reviews', async () => {
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId: githubIntegrationId,
      repoFullName: repo,
      prNumber: 46,
      prUrl: `https://github.com/${repo}/pull/46`,
      prTitle: 'ledger superseded settle',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/ledger-superseded-settle',
      headSha: sha('sha-ledger-superseded-settle'),
      platform: 'github',
      triggerSource: 'webhook',
    });
    createdReviewIds.push(reviewId);

    const cancelled = await cancelSupersededReviewsForPR(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        repoFullName: repo,
        prNumber: 46,
        platformIntegrationId: githubIntegrationId,
      },
      sha('sha-ledger-superseded-settle-new')
    );

    expect(cancelled.map(row => row.id)).toEqual([reviewId]);
    expect(cancelled[0]?.triggerSource).toBe('webhook');

    const [ledgerRow] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledgerRow?.status).toBe('superseded');
  });

  it('keeps a dispatch reservation while superseding for a new push', async () => {
    const reviewId = await createReview({
      headSha: sha('sha-superseded-reservation'),
      prNumber: 47,
      platformIntegrationId: githubIntegrationId,
    });
    const attempt = await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'queued' });
    await updateCodeReviewStatus(reviewId, 'queued');
    const reservationId = crypto.randomUUID();
    await db
      .update(cloud_agent_code_reviews)
      .set({ dispatch_reservation_id: reservationId })
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    const cancelled = await cancelSupersededReviewsForPR(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        repoFullName: repo,
        prNumber: 47,
        platformIntegrationId: githubIntegrationId,
      },
      sha('sha-superseded-reservation-new')
    );

    expect(cancelled.map(row => row.id)).toEqual([reviewId]);
    expect(cancelled[0]?.latestActiveAttemptId).toBe(attempt.id);

    const [row] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        terminalReason: cloud_agent_code_reviews.terminal_reason,
        errorMessage: cloud_agent_code_reviews.error_message,
        dispatchReservationId: cloud_agent_code_reviews.dispatch_reservation_id,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(row).toEqual({
      status: 'cancelled',
      terminalReason: 'superseded',
      errorMessage: 'Superseded by new push',
      dispatchReservationId: reservationId,
    });
  });
});

describe('findPreviousCompletedReview', () => {
  let testUser: User;
  let githubIntegrationId: string;
  let gitLabIntegrationAId: string;
  let gitLabIntegrationBId: string;
  const createdReviewIds: string[] = [];
  const gitLabRepo = `${REPO}-gitlab-scope`;

  beforeAll(async () => {
    testUser = await insertTestUser();
    const [githubIntegration, gitLabIntegrationA, gitLabIntegrationB] = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_user_id: testUser.id,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `github-${Date.now()}-${Math.random()}`,
          platform_account_id: 'github',
          platform_account_login: 'github',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: testUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `gitlab-a-${Date.now()}-${Math.random()}`,
          platform_account_id: 'gitlab-a',
          platform_account_login: 'gitlab-a',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: testUser.id,
          platform: 'gitlab',
          integration_type: 'oauth',
          platform_installation_id: `gitlab-b-${Date.now()}-${Math.random()}`,
          platform_account_id: 'gitlab-b',
          platform_account_login: 'gitlab-b',
          repository_access: 'all',
          integration_status: 'active',
        },
      ])
      .returning({ id: platform_integrations.id });
    if (!githubIntegration || !gitLabIntegrationA || !gitLabIntegrationB) {
      throw new Error('Expected review continuation integrations');
    }
    githubIntegrationId = githubIntegration.id;
    gitLabIntegrationAId = gitLabIntegrationA.id;
    gitLabIntegrationBId = gitLabIntegrationB.id;
  });

  afterEach(async () => {
    const activeIds = await db
      .select({ id: cloud_agent_code_reviews.id })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          inArray(cloud_agent_code_reviews.id, createdReviewIds),
          inArray(cloud_agent_code_reviews.status, ['pending', 'queued', 'running'])
        )
      );
    for (const { id } of activeIds) {
      await updateCodeReviewStatus(id, 'cancelled', {
        terminalReason: 'superseded',
        errorMessage: 'Cleaned up by test',
      });
    }
  });

  afterAll(async () => {
    for (const id of createdReviewIds) {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, id));
    }
    await db
      .delete(platform_integrations)
      .where(
        inArray(platform_integrations.id, [
          githubIntegrationId,
          gitLabIntegrationAId,
          gitLabIntegrationBId,
        ])
      );
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function createReview(headSha: string) {
    const id = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId: githubIntegrationId,
      repoFullName: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: 'test PR',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/test',
      headSha,
      platform: 'github',
    });
    createdReviewIds.push(id);
    return id;
  }

  async function createManualReview(headSha: string) {
    const id = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId: githubIntegrationId,
      repoFullName: REPO,
      prNumber: 42,
      prUrl: `https://github.com/${REPO}/pull/42`,
      prTitle: 'test PR',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/test',
      headSha,
      platform: 'github',
      manualConfig: {
        agentConfig: { review_style: 'balanced', focus_areas: [], model_slug: 'test-model' },
        instructions: null,
        outputMode: 'provider',
      },
    });
    createdReviewIds.push(id);
    return id;
  }

  async function createGitLabReview(
    headSha: string,
    integrationId: string,
    projectId: number,
    repoFullName = gitLabRepo
  ) {
    const id = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      repoFullName,
      prNumber: 42,
      prUrl: `https://gitlab.example.com/${repoFullName}/-/merge_requests/42`,
      prTitle: 'test GitLab MR',
      prAuthor: 'gitlab-user',
      baseRef: 'main',
      headRef: 'feature/test',
      headSha,
      platform: 'gitlab',
      platformIntegrationId: integrationId,
      platformProjectId: projectId,
    });
    createdReviewIds.push(id);
    return id;
  }

  function githubReviewScope() {
    return {
      owner: { type: 'user' as const, id: testUser.id, userId: testUser.id },
      platform: 'github' as const,
      repoFullName: REPO,
      prNumber: 42,
      platformIntegrationId: githubIntegrationId,
    };
  }

  it('returns null when no previous completed review exists', async () => {
    const result = await findPreviousCompletedReview(githubReviewScope(), sha('abc123'));
    expect(result).toBeNull();
  });

  it('returns head_sha and session_id: null for a completed review without session', async () => {
    const id = await createReview(sha('sha-no-session'));
    await updateCodeReviewStatus(id, 'completed');

    const result = await findPreviousCompletedReview(githubReviewScope(), sha('other-sha'));
    expect(result).not.toBeNull();
    expect(result!.head_sha).toBe(sha('sha-no-session'));
    expect(result!.session_id).toBeNull();
  });

  it('returns head_sha and session_id for a completed review with session', async () => {
    const id = await createReview(sha('sha-with-session'));
    await updateCodeReviewStatus(id, 'completed', {
      sessionId: 'agent_test123',
    });

    const result = await findPreviousCompletedReview(githubReviewScope(), sha('other-sha'));
    expect(result).not.toBeNull();
    expect(result!.head_sha).toBe(sha('sha-with-session'));
    expect(result!.session_id).toBe('agent_test123');
  });

  it('excludes the current SHA', async () => {
    const result = await findPreviousCompletedReview(githubReviewScope(), sha('sha-with-session'));
    // Should skip "sha-with-session" and fall back to "sha-no-session"
    expect(result).not.toBeNull();
    expect(result!.head_sha).toBe(sha('sha-no-session'));
  });

  it('returns the most recent completed review', async () => {
    const id = await createReview(sha('sha-newer'));
    await updateCodeReviewStatus(id, 'completed', {
      sessionId: 'agent_newer',
    });

    const result = await findPreviousCompletedReview(githubReviewScope(), sha('other-sha'));
    expect(result).not.toBeNull();
    expect(result!.head_sha).toBe(sha('sha-newer'));
    expect(result!.session_id).toBe('agent_newer');
  });

  it('ignores non-completed reviews', async () => {
    const id = await createReview(sha('sha-running'));
    await updateCodeReviewStatus(id, 'running', {
      sessionId: 'agent_running',
    });

    // Should still return the most recent *completed* one
    const result = await findPreviousCompletedReview(githubReviewScope(), sha('other-sha'));
    expect(result).not.toBeNull();
    expect(result!.head_sha).toBe(sha('sha-newer'));
    expect(result!.session_id).toBe('agent_newer');
  });

  it('ensures session_id and head_sha come from the same row', async () => {
    // Create a completed review with no session (simulates v1 legacy)
    const legacyId = await createReview(sha('sha-legacy-newest'));
    await updateCodeReviewStatus(legacyId, 'completed');

    const result = await findPreviousCompletedReview(githubReviewScope(), sha('other-sha'));
    expect(result).not.toBeNull();
    // The newest completed review has no session — both fields from same row
    expect(result!.head_sha).toBe(sha('sha-legacy-newest'));
    expect(result!.session_id).toBeNull();
  });

  function gitLabReviewScope(platformIntegrationId: string, repoFullName = gitLabRepo) {
    return {
      owner: { type: 'user' as const, id: testUser.id, userId: testUser.id },
      platform: 'gitlab' as const,
      repoFullName,
      prNumber: 42,
      platformIntegrationId,
    };
  }

  it('returns each integration its own previous review session when repository and MR number match', async () => {
    const integrationAReviewId = await createGitLabReview(
      sha('gitlab-integration-a-sha'),
      gitLabIntegrationAId,
      501
    );
    const integrationBReviewId = await createGitLabReview(
      sha('gitlab-integration-b-sha'),
      gitLabIntegrationBId,
      501
    );
    await updateCodeReviewStatus(integrationAReviewId, 'completed', {
      sessionId: 'agent_integration_a',
    });
    await updateCodeReviewStatus(integrationBReviewId, 'completed', {
      sessionId: 'agent_integration_b',
    });

    await expect(
      findPreviousCompletedReview(
        gitLabReviewScope(gitLabIntegrationAId),
        sha('current-gitlab-sha')
      )
    ).resolves.toEqual({
      head_sha: sha('gitlab-integration-a-sha'),
      session_id: 'agent_integration_a',
    });
    await expect(
      findPreviousCompletedReview(
        gitLabReviewScope(gitLabIntegrationBId),
        sha('current-gitlab-sha')
      )
    ).resolves.toEqual({
      head_sha: sha('gitlab-integration-b-sha'),
      session_id: 'agent_integration_b',
    });
  });

  it('returns null when the scoped integration has no completed review of the repository', async () => {
    const repoFullName = `${gitLabRepo}-other-integration`;
    const otherIntegrationReviewId = await createGitLabReview(
      sha('gitlab-foreign-integration-sha'),
      gitLabIntegrationBId,
      601,
      repoFullName
    );
    await updateCodeReviewStatus(otherIntegrationReviewId, 'completed', {
      sessionId: 'agent_foreign_integration',
    });

    const result = await findPreviousCompletedReview(
      gitLabReviewScope(gitLabIntegrationAId, repoFullName),
      sha('current-gitlab-sha')
    );
    expect(result).toBeNull();
  });

  it('does not return GitLab context for a GitHub review scope', async () => {
    const result = await findPreviousCompletedReview(
      {
        ...githubReviewScope(),
        repoFullName: gitLabRepo,
      },
      sha('current-gitlab-sha')
    );
    expect(result).toBeNull();
  });

  it('excludes a completed manual review unless manual reviews are requested', async () => {
    const automaticId = await createReview(sha('sha-automatic-older'));
    await updateCodeReviewStatus(automaticId, 'completed');
    // Keep the two rows' created_at values distinct so the newest row wins.
    await new Promise(resolve => setTimeout(resolve, 10));
    const manualId = await createManualReview(sha('sha-manual-newest'));
    await updateCodeReviewStatus(manualId, 'completed');

    await expect(
      findPreviousCompletedReview(githubReviewScope(), sha('other-sha'))
    ).resolves.toEqual({
      head_sha: sha('sha-automatic-older'),
      session_id: null,
    });

    await expect(
      findPreviousCompletedReview(githubReviewScope(), sha('other-sha'), {
        includeManualReviews: true,
      })
    ).resolves.toEqual({ head_sha: sha('sha-manual-newest'), session_id: null });
  });

  it('persists terminal_reason for failed reviews', async () => {
    const id = await createReview(sha('sha-billing'));
    await updateCodeReviewStatus(id, 'failed', {
      errorMessage: 'Insufficient credits: add credits to continue',
      terminalReason: 'billing',
    });

    const [review] = await db
      .select({ terminalReason: cloud_agent_code_reviews.terminal_reason })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, id))
      .limit(1);

    expect(review?.terminalReason).toBe('billing');
  });

  it('creates new reviews with agent_version set to v2', async () => {
    const id = await createReview(sha('sha-v2-default'));

    const [review] = await db
      .select({ agentVersion: cloud_agent_code_reviews.agent_version })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, id))
      .limit(1);

    expect(review?.agentVersion).toBe('v2');
  });

  it('creates, links, lists, and updates code review attempts', async () => {
    const reviewId = await createReview(sha('sha-attempts'));
    const firstAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_attempt_1',
      cliSessionId: 'ses_attempt_1',
    });
    const secondAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      retryOfAttemptId: firstAttempt.id,
      retryReason: 'infra_failure',
      status: 'pending',
    });

    expect(firstAttempt.attempt_number).toBe(1);
    expect(secondAttempt.attempt_number).toBe(2);
    expect(secondAttempt.retry_of_attempt_id).toBe(firstAttempt.id);

    const attempts = await listCodeReviewAttempts(reviewId);
    expect(attempts.map(attempt => attempt.attempt_number)).toEqual([1, 2]);

    await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_attempt_1',
      errorMessage: 'Container shutdown: SIGTERM',
      terminalReason: 'sandbox_error',
    });

    const [updatedFirstAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, firstAttempt.id))
      .limit(1);

    expect(updatedFirstAttempt?.status).toBe('failed');
    expect(updatedFirstAttempt?.error_message).toBe('Container shutdown: SIGTERM');
  });

  it('updates the attempt matched by session id even when a newer attempt exists', async () => {
    const reviewId = await createReview(sha('sha-matched-session-attempt'));
    const matchedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_matched_session',
    });
    const newerAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      retryOfAttemptId: matchedAttempt.id,
      retryReason: 'manual_retrigger',
      status: 'running',
      sessionId: 'agent_newer_session',
    });

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_matched_session',
      errorMessage: 'matched session callback',
      terminalReason: 'sandbox_error',
    });

    expect(result.id).toBe(matchedAttempt.id);
    expect(result.status).toBe('failed');
    expect(result.error_message).toBe('matched session callback');

    const unchangedNewer = await getCodeReviewAttemptForReview(reviewId, newerAttempt.id);
    expect(unchangedNewer?.status).toBe('running');
    expect(unchangedNewer?.error_message).toBeNull();
  });

  it('updates the attempt matched by cli session id when no session id matches', async () => {
    const reviewId = await createReview(sha('sha-matched-cli-attempt'));
    const matchedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_cli_match',
      cliSessionId: 'ses_cli_match',
    });
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'pending',
    });

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_unknown_session',
      cliSessionId: 'ses_cli_match',
      errorMessage: 'cli session callback',
    });

    expect(result.id).toBe(matchedAttempt.id);
    expect(result.status).toBe('failed');
    expect(result.error_message).toBe('cli session callback');
  });

  it('returns the latest attempt unchanged when the callback session differs from it', async () => {
    const reviewId = await createReview(sha('sha-mismatched-session-callback'));
    const latestAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_latest_session',
    });

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_stale_session',
      errorMessage: 'stale callback',
    });

    expect(result.id).toBe(latestAttempt.id);
    expect(result.status).toBe('running');

    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, latestAttempt.id);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.error_message).toBeNull();
  });

  it('creates an attempt when the callback session matches no existing attempt', async () => {
    const reviewId = await createReview(sha('sha-unmatched-callback-create'));

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_first_callback',
      cliSessionId: 'ses_first_callback',
      executionId: 'exec_first_callback',
      errorMessage: 'container exited',
      terminalReason: 'sandbox_error',
    });

    expect(result.status).toBe('failed');
    expect(result.session_id).toBe('agent_first_callback');
    expect(result.cli_session_id).toBe('ses_first_callback');
    expect(result.execution_id).toBe('exec_first_callback');
    expect(result.error_message).toBe('container exited');
    expect(result.terminal_reason).toBe('sandbox_error');

    const attempts = await listCodeReviewAttempts(reviewId);
    expect(attempts.map(attempt => attempt.id)).toEqual([result.id]);
  });

  it('does not reopen a terminal attempt without session ids', async () => {
    const reviewId = await createReview(sha('sha-terminal-attempt'));
    const failedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      errorMessage: 'startup failed',
      terminalReason: 'sandbox_error',
    });

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_late',
      cliSessionId: 'ses_late',
      executionId: 'exec_late',
    });

    expect(result.id).toBe(failedAttempt.id);
    expect(result.status).toBe('failed');
    expect(result.session_id).toBeNull();
    expect(result.cli_session_id).toBeNull();
    expect(result.execution_id).toBeNull();

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, failedAttempt.id))
      .limit(1);

    expect(storedAttempt?.status).toBe('failed');
    expect(storedAttempt?.session_id).toBeNull();
    expect(storedAttempt?.cli_session_id).toBeNull();
    expect(storedAttempt?.execution_id).toBeNull();
  });

  it('keeps a cancelled attempt intact when a late completed callback names it explicitly', async () => {
    const reviewId = await createReview(sha('sha-late-callback-explicit'));
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_cancelled_explicit',
    });
    await expect(cancelCodeReview(reviewId)).resolves.toBe(true);

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'completed',
      sessionId: 'agent_cancelled_explicit',
      completedAt: new Date('2026-03-04T05:06:07.000Z'),
    });

    expect(result.id).toBe(attempt.id);
    expect(result.status).toBe('cancelled');

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id))
      .limit(1);

    expect(storedAttempt?.status).toBe('cancelled');
    expect(storedAttempt?.terminal_reason).toBe('user_cancelled');
    expect(storedAttempt?.error_message).toBe('Cancelled by user');
    expect(new Date(storedAttempt?.completed_at ?? '').getTime()).not.toBe(
      new Date('2026-03-04T05:06:07.000Z').getTime()
    );
  });

  it('keeps a cancelled attempt intact when a late completed callback matches its session', async () => {
    const reviewId = await createReview(sha('sha-late-callback-session'));
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_cancelled_session',
    });
    await expect(cancelCodeReview(reviewId)).resolves.toBe(true);

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'completed',
      sessionId: 'agent_cancelled_session',
      completedAt: new Date('2026-03-04T05:06:07.000Z'),
    });

    expect(result.id).toBe(attempt.id);
    expect(result.status).toBe('cancelled');

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id))
      .limit(1);

    expect(storedAttempt?.status).toBe('cancelled');
    expect(storedAttempt?.terminal_reason).toBe('user_cancelled');
    expect(storedAttempt?.error_message).toBe('Cancelled by user');
    expect(new Date(storedAttempt?.completed_at ?? '').getTime()).not.toBe(
      new Date('2026-03-04T05:06:07.000Z').getTime()
    );
  });

  it('does not reopen a cancelled attempt when a running callback matches its session', async () => {
    const reviewId = await createReview(sha('sha-running-callback-cancelled'));
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_running_late',
      cliSessionId: 'ses_running_late',
    });
    await expect(cancelCodeReview(reviewId)).resolves.toBe(true);

    const result = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent_running_late',
      cliSessionId: 'ses_running_late',
      executionId: 'exec_running_late',
    });

    expect(result.id).toBe(attempt.id);
    expect(result.status).toBe('cancelled');

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id))
      .limit(1);

    expect(storedAttempt?.status).toBe('cancelled');
    expect(storedAttempt?.session_id).toBe('agent_running_late');
    expect(storedAttempt?.cli_session_id).toBe('ses_running_late');
    expect(storedAttempt?.execution_id).toBeNull();
  });

  it('creates only one infra retry attempt for the same failed attempt', async () => {
    const reviewId = await createReview(sha('sha-infra-retry'));
    await updateCodeReviewStatus(reviewId, 'running', { sessionId: 'agent_failed' });
    const failedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent_failed',
      terminalReason: 'sandbox_error',
    });

    const first = await createInfraRetryAttemptIfMissing({
      codeReviewId: reviewId,
      retryOfAttemptId: failedAttempt.id,
    });
    const second = await createInfraRetryAttemptIfMissing({
      codeReviewId: reviewId,
      retryOfAttemptId: failedAttempt.id,
    });

    expect(first.outcome).toBe('created');
    expect(second.outcome).toBe('existing-for-attempt');
    if (first.outcome !== 'created' || second.outcome !== 'existing-for-attempt') {
      throw new Error('Expected created retry followed by existing retry');
    }
    expect(second.attempt.id).toBe(first.attempt.id);

    const attempts = await listCodeReviewAttempts(reviewId);
    expect(attempts.filter(attempt => attempt.retry_reason === 'infra_failure')).toHaveLength(1);
  });

  it('does not create an infra retry attempt for a superseded review', async () => {
    const reviewId = await createReview(sha('sha-superseded-retry'));
    const failedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      terminalReason: 'sandbox_error',
    });
    await updateCodeReviewStatus(reviewId, 'cancelled', {
      terminalReason: 'superseded',
      errorMessage: 'Superseded by new push',
    });

    const result = await createInfraRetryAttemptIfMissing({
      codeReviewId: reviewId,
      retryOfAttemptId: failedAttempt.id,
    });

    expect(result).toEqual({
      outcome: 'skipped-inactive',
      reviewStatus: 'cancelled',
      terminalReason: 'superseded',
    });

    const attempts = await listCodeReviewAttempts(reviewId);
    expect(attempts.filter(attempt => attempt.retry_reason === 'infra_failure')).toHaveLength(0);
  });

  it('updates an explicit attempt id even when a newer attempt exists', async () => {
    const reviewId = await createReview(sha('sha-explicit-attempt'));
    const firstAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-first',
    });
    const newerAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      retryOfAttemptId: firstAttempt.id,
      retryReason: 'manual_retrigger',
      status: 'running',
      sessionId: 'agent-second',
    });

    const updated = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      attemptId: firstAttempt.id,
      status: 'cancelled',
      errorMessage: 'superseded callback',
    });

    const updatedFirst = await getCodeReviewAttemptForReview(reviewId, firstAttempt.id);
    const unchangedLatest = await getCodeReviewAttemptForReview(reviewId, newerAttempt.id);

    expect(updated.id).toBe(firstAttempt.id);
    expect(updatedFirst?.status).toBe('cancelled');
    expect(updatedFirst?.error_message).toBe('superseded callback');
    expect(unchangedLatest?.status).toBe('running');
  });

  it('leaves a terminal explicit attempt untouched and returns its stored row', async () => {
    const reviewId = await createReview(sha('sha-terminal-explicit-attempt'));
    const terminalAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent-terminal',
      errorMessage: 'startup failed',
      terminalReason: 'sandbox_error',
    });

    const returned = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      attemptId: terminalAttempt.id,
      status: 'cancelled',
      errorMessage: 'late callback',
      terminalReason: 'superseded',
    });

    expect(returned.id).toBe(terminalAttempt.id);
    expect(returned.status).toBe('failed');
    expect(returned.error_message).toBe('startup failed');
    expect(returned.terminal_reason).toBe('sandbox_error');

    const stored = await getCodeReviewAttemptForReview(reviewId, terminalAttempt.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('startup failed');
    expect(stored?.terminal_reason).toBe('sandbox_error');
    expect(stored?.completed_at).toBe(terminalAttempt.completed_at);
  });

  it('throws for an explicit missing attempt id', async () => {
    const reviewId = await createReview(sha('sha-missing-explicit-attempt'));
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-existing',
    });

    await expect(
      updateCodeReviewAttemptForCallback({
        codeReviewId: reviewId,
        attemptId: '00000000-0000-0000-0000-000000000999',
        status: 'failed',
        errorMessage: 'bad callback',
      })
    ).rejects.toThrow('not found');
  });

  it('snapshots analytics enrollment once for a dispatched attempt', async () => {
    const reviewId = await createReview(sha('sha-analytics-snapshot'));
    const [review] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    const enabledAttempt = await ensureCurrentCodeReviewAttemptFromReview(review, true);
    const unchangedAttempt = await ensureCurrentCodeReviewAttemptFromReview(review, false);

    expect(enabledAttempt.analytics_enabled_at_dispatch).toBe(true);
    expect(unchangedAttempt.id).toBe(enabledAttempt.id);
    expect(unchangedAttempt.analytics_enabled_at_dispatch).toBe(true);
  });

  it('copies analytics enrollment to an infrastructure retry attempt', async () => {
    const reviewId = await createReview(sha('sha-analytics-retry-snapshot'));
    await updateCodeReviewStatus(reviewId, 'running');
    const failedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      analyticsEnabledAtDispatch: true,
    });

    const result = await createInfraRetryAttemptIfMissing({
      codeReviewId: reviewId,
      retryOfAttemptId: failedAttempt.id,
    });

    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') throw new Error('Expected infrastructure retry attempt');
    expect(result.attempt.analytics_enabled_at_dispatch).toBe(true);
  });

  it('reads review attempts once and preserves existing-for-review retry deduplication', async () => {
    const reviewId = await createReview(sha('sha-infra-retry-dedupe'));
    await updateCodeReviewStatus(reviewId, 'running');
    const firstSource = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      terminalReason: 'sandbox_error',
    });
    const firstRetry = await createInfraRetryAttemptIfMissing({
      codeReviewId: reviewId,
      retryOfAttemptId: firstSource.id,
    });
    expect(firstRetry.outcome).toBe('created');
    if (firstRetry.outcome !== 'created') {
      throw new Error('Expected infrastructure retry attempt');
    }

    const secondSource = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      terminalReason: 'sandbox_error',
    });
    const measured = await measureQueryCount(() =>
      createInfraRetryAttemptIfMissing({
        codeReviewId: reviewId,
        retryOfAttemptId: secondSource.id,
      })
    );

    expect(measured.result.outcome).toBe('existing-for-review');
    if (measured.result.outcome !== 'existing-for-review') {
      throw new Error('Expected existing-for-review retry outcome');
    }
    expect(measured.result.attempt.id).toBe(firstRetry.attempt.id);
    expect(measured.queryCount).toBeLessThanOrEqual(5);

    const attempts = await listCodeReviewAttempts(reviewId);
    expect(attempts.filter(attempt => attempt.retry_reason === 'infra_failure')).toHaveLength(1);

    await expect(
      createInfraRetryAttemptIfMissing({
        codeReviewId: reviewId,
        retryOfAttemptId: crypto.randomUUID(),
      })
    ).rejects.toThrow('not found for review');
  });
});

describe('getSessionUsageFromBilling', () => {
  const usageIds: string[] = [];

  afterEach(async () => {
    if (usageIds.length === 0) return;

    await db
      .delete(microdollar_usage_metadata)
      .where(inArray(microdollar_usage_metadata.id, usageIds));
    await db.delete(microdollar_usage).where(inArray(microdollar_usage.id, usageIds));
    usageIds.length = 0;
  });

  it('excludes later usage when a completed review session is reused', async () => {
    const sessionId = `ses_usage_window_${crypto.randomUUID()}`;
    const firstUsageId = crypto.randomUUID();
    const laterUsageId = crypto.randomUUID();
    usageIds.push(firstUsageId, laterUsageId);

    await db.insert(microdollar_usage).values([
      {
        id: firstUsageId,
        kilo_user_id: 'code-review-usage-test',
        cost: 100,
        input_tokens: 1000,
        output_tokens: 100,
        cache_write_tokens: 100,
        cache_hit_tokens: 600,
        created_at: '2026-06-18T10:00:00.000Z',
        model: 'anthropic/claude-sonnet-4.6',
      },
      {
        id: laterUsageId,
        kilo_user_id: 'code-review-usage-test',
        cost: 200,
        input_tokens: 2000,
        output_tokens: 200,
        cache_write_tokens: 200,
        cache_hit_tokens: 1200,
        created_at: '2026-06-18T12:00:00.000Z',
        model: 'openai/gpt-4o',
      },
    ]);
    await db.insert(microdollar_usage_metadata).values([
      {
        id: firstUsageId,
        session_id: sessionId,
        created_at: '2026-06-18T10:00:00.000Z',
      },
      {
        id: laterUsageId,
        session_id: sessionId,
        created_at: '2026-06-18T12:00:00.000Z',
      },
    ]);

    await expect(
      getSessionUsageFromBilling(sessionId, '2026-06-18T09:00:00.000Z', '2026-06-18T11:00:00.000Z')
    ).resolves.toEqual({
      model: 'anthropic/claude-sonnet-4.6',
      totalTokensIn: 1000,
      totalTokensOut: 100,
      tokensIn: 300,
      tokensOut: 100,
      cachedTokens: 700,
      totalCostMusd: 100,
    });
  });

  type UsageRow = {
    model: string | null;
    input: number;
    output: number;
    cacheHit: number;
    cacheWrite: number;
    cost: number;
    createdAt: string;
  };

  async function insertSessionUsage(sessionId: string, rows: UsageRow[]) {
    const ids = rows.map(() => crypto.randomUUID());
    usageIds.push(...ids);

    await db.insert(microdollar_usage).values(
      rows.map((row, index) => ({
        id: ids[index]!,
        kilo_user_id: 'code-review-usage-test',
        cost: row.cost,
        input_tokens: row.input,
        output_tokens: row.output,
        cache_write_tokens: row.cacheWrite,
        cache_hit_tokens: row.cacheHit,
        created_at: row.createdAt,
        model: row.model,
      }))
    );
    await db.insert(microdollar_usage_metadata).values(
      rows.map((row, index) => ({
        id: ids[index]!,
        session_id: sessionId,
        created_at: row.createdAt,
      }))
    );
  }

  it('sums every model in the window and reports the model with the most tokens', async () => {
    const sessionId = `ses_usage_multi_model_${crypto.randomUUID()}`;
    await insertSessionUsage(sessionId, [
      {
        model: 'anthropic/claude-sonnet-4.6',
        input: 1000,
        output: 100,
        cacheHit: 600,
        cacheWrite: 100,
        cost: 100,
        createdAt: '2026-06-18T10:00:00.000Z',
      },
      {
        model: 'openai/gpt-4o',
        input: 2000,
        output: 200,
        cacheHit: 1200,
        cacheWrite: 200,
        cost: 200,
        createdAt: '2026-06-18T10:30:00.000Z',
      },
    ]);

    await expect(
      getSessionUsageFromBilling(sessionId, '2026-06-18T09:00:00.000Z', '2026-06-18T11:00:00.000Z')
    ).resolves.toEqual({
      model: 'openai/gpt-4o',
      totalTokensIn: 3000,
      totalTokensOut: 300,
      tokensIn: 900,
      tokensOut: 300,
      cachedTokens: 2100,
      totalCostMusd: 300,
    });
  });

  it('resolves a top-model tie to the same model every time', async () => {
    const sessionId = `ses_usage_tie_${crypto.randomUUID()}`;
    await insertSessionUsage(sessionId, [
      {
        model: 'zeta/tied-model',
        input: 500,
        output: 50,
        cacheHit: 0,
        cacheWrite: 0,
        cost: 10,
        createdAt: '2026-06-18T10:00:00.000Z',
      },
      {
        model: 'alpha/tied-model',
        input: 500,
        output: 50,
        cacheHit: 0,
        cacheWrite: 0,
        cost: 10,
        createdAt: '2026-06-18T10:30:00.000Z',
      },
    ]);

    const usage = await getSessionUsageFromBilling(
      sessionId,
      '2026-06-18T09:00:00.000Z',
      '2026-06-18T11:00:00.000Z'
    );

    expect(usage?.model).toBe('alpha/tied-model');
    expect(usage?.totalTokensIn).toBe(1000);
    expect(usage?.totalCostMusd).toBe(20);
  });

  it('returns null when the window holds no usage', async () => {
    const sessionId = `ses_usage_empty_${crypto.randomUUID()}`;
    await insertSessionUsage(sessionId, [
      {
        model: 'anthropic/claude-sonnet-4.6',
        input: 1000,
        output: 100,
        cacheHit: 600,
        cacheWrite: 100,
        cost: 100,
        createdAt: '2026-06-18T12:00:00.000Z',
      },
    ]);

    await expect(
      getSessionUsageFromBilling(sessionId, '2026-06-18T09:00:00.000Z', '2026-06-18T11:00:00.000Z')
    ).resolves.toBeNull();
  });
});

describe('resetCodeReviewForRetry', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(status: string, overrides: Record<string, unknown> = {}) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        status,
        ...overrides,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  it('resets a failed review and returns 1', async () => {
    const reviewId = await insertReview('failed', {
      session_id: 'agent-first',
      error_message: 'Container shutdown: SIGTERM',
      terminal_reason: 'sandbox_error',
      model: 'anthropic/claude-sonnet-4.6',
      total_tokens_in: 1200,
      total_tokens_out: 340,
      total_cost_musd: 56780,
      gitlab_running_status_sha: 'commit-before-retry',
      gitlab_running_status_attempt_id: '00000000-0000-0000-0000-0000000000a1',
    });

    const result = await resetCodeReviewForRetry(reviewId);

    expect(result).toEqual({ outcome: 'reset', count: 1 });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.status).toBe('pending');
    expect(stored?.session_id).toBeNull();
    expect(stored?.error_message).toBeNull();
    expect(stored?.model).toBeNull();
    expect(stored?.total_tokens_in).toBeNull();
    expect(stored?.total_tokens_out).toBeNull();
    expect(stored?.total_cost_musd).toBeNull();
    expect(stored?.gitlab_running_status_sha).toBeNull();
    expect(stored?.gitlab_running_status_attempt_id).toBeNull();
  });

  it('resets a plain cancelled review and a failed review and returns 1', async () => {
    const cancelledReviewId = await insertReview('cancelled', {
      terminal_reason: 'user_cancelled',
      error_message: 'Cancelled by user',
      session_id: 'agent-cancelled-reset',
      completed_at: new Date('2026-02-01T02:00:00.000Z').toISOString(),
    });

    await expect(resetCodeReviewForRetry(cancelledReviewId)).resolves.toEqual({
      outcome: 'reset',
      count: 1,
    });

    const resetCancelled = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, cancelledReviewId),
    });
    expect(resetCancelled?.status).toBe('pending');
    expect(resetCancelled?.terminal_reason).toBeNull();
    expect(resetCancelled?.error_message).toBeNull();
    expect(resetCancelled?.session_id).toBeNull();
    expect(resetCancelled?.completed_at).toBeNull();

    const failedReviewId = await insertReview('failed', {
      terminal_reason: 'sandbox_error',
      error_message: 'Container shutdown: SIGTERM',
    });

    await expect(resetCodeReviewForRetry(failedReviewId)).resolves.toEqual({
      outcome: 'reset',
      count: 1,
    });

    const resetFailed = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, failedReviewId),
    });
    expect(resetFailed?.status).toBe('pending');
    expect(resetFailed?.terminal_reason).toBeNull();
  });

  it('returns 0 for a review that is not in a retriggable terminal state', async () => {
    const reviewId = await insertReview('pending');

    const result = await resetCodeReviewForRetry(reviewId);

    expect(result).toEqual({ outcome: 'reset', count: 0 });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.status).toBe('pending');
  });

  it('returns 0 for a superseded review even though it is cancelled and leaves the row unchanged', async () => {
    const reviewId = await insertReview('cancelled', {
      terminal_reason: 'superseded',
      error_message: 'Superseded by new push',
      session_id: 'agent-superseded',
    });

    const before = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });

    const result = await resetCodeReviewForRetry(reviewId);

    expect(result).toEqual({ outcome: 'reset', count: 0 });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored).toStrictEqual(before);
  });

  it('reports an active-publisher conflict instead of raising the unique violation', async () => {
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `reset-conflict-${crypto.randomUUID()}`,
        platform_account_id: 'reset-conflict',
        platform_account_login: 'reset-conflict',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) throw new Error('Expected reset conflict integration');
    const repo = `${REPO}-reset-conflict`;
    try {
      await insertReview('pending', {
        platform_integration_id: integration.id,
        repo_full_name: repo,
        pr_number: 31,
        head_sha: sha('sha-active-publisher'),
      });
      const failedId = await insertReview('failed', {
        platform_integration_id: integration.id,
        repo_full_name: repo,
        pr_number: 31,
        head_sha: sha('sha-failed-publisher'),
        terminal_reason: 'sandbox_error',
        error_message: 'Container shutdown: SIGTERM',
      });

      await expect(resetCodeReviewForRetry(failedId)).resolves.toEqual({
        outcome: 'active_publisher_conflict',
      });

      const stored = await db.query.cloud_agent_code_reviews.findFirst({
        where: eq(cloud_agent_code_reviews.id, failedId),
      });
      expect(stored?.status).toBe('failed');
      expect(stored?.terminal_reason).toBe('sandbox_error');
    } finally {
      await db.delete(platform_integrations).where(eq(platform_integrations.id, integration.id));
    }
  });

  it('persists sanitized previous summaries while preserving null and valid markdown', async () => {
    const reviewId = await insertReview('pending');

    await updatePreviousReviewSummary(reviewId, {
      body: '## Summary\nactual\0NUL, literal \\u0000, and 😀',
      headSha: sha('previous-head-sha'),
      observed: true,
    });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.previous_summary_body).toBe(
      '## Summary\nactual\ufffdNUL, literal \\u0000, and 😀'
    );
    expect(stored?.previous_summary_head_sha).toBe(sha('previous-head-sha'));
    expect(stored?.previous_summary_observed).toBe(true);

    await updatePreviousReviewSummary(reviewId, { body: null, headSha: null, observed: false });

    const cleared = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(cleared?.previous_summary_body).toBeNull();
    expect(cleared?.previous_summary_head_sha).toBeNull();
    expect(cleared?.previous_summary_observed).toBe(false);
  });

  it('marks a reserved review failed when its dispatch error contains a NUL character', async () => {
    const reservationId = crypto.randomUUID();
    const reviewId = await insertReview('queued', {
      dispatch_reservation_id: reservationId,
    });

    await expect(
      failReservedQueuedReview(reviewId, reservationId, 'Dispatch failed: actual\0NUL')
    ).resolves.toBe(true);

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.status).toBe('failed');
    expect(stored?.dispatch_reservation_id).toBeNull();
    expect(stored?.error_message).toBe('Dispatch failed: actual\ufffdNUL');
  });

  it('atomically fails non-terminal attempts and leaves terminal attempts untouched', async () => {
    const reservationId = crypto.randomUUID();
    const reviewId = await insertReview('queued', {
      dispatch_reservation_id: reservationId,
    });
    const queuedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'queued',
    });
    const runningAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });
    const completedAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'completed',
    });

    await expect(
      failReservedQueuedReview(
        reviewId,
        reservationId,
        'Dispatch failed: upstream unavailable',
        'upstream_error'
      )
    ).resolves.toBe(true);

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored).toEqual(
      expect.objectContaining({
        status: 'failed',
        dispatch_reservation_id: null,
        error_message: 'Dispatch failed: upstream unavailable',
        terminal_reason: 'upstream_error',
        completed_at: expect.any(String),
      })
    );

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, reviewId));
    const byId = new Map(attempts.map(attempt => [attempt.id, attempt]));
    expect(byId.get(queuedAttempt.id)).toEqual(
      expect.objectContaining({
        status: 'failed',
        error_message: 'Dispatch failed: upstream unavailable',
        terminal_reason: 'upstream_error',
        completed_at: expect.any(String),
      })
    );
    expect(byId.get(runningAttempt.id)).toEqual(
      expect.objectContaining({
        status: 'failed',
        error_message: 'Dispatch failed: upstream unavailable',
        terminal_reason: 'upstream_error',
        completed_at: expect.any(String),
      })
    );
    expect(byId.get(completedAttempt.id)).toEqual(
      expect.objectContaining({
        status: 'completed',
        error_message: null,
        terminal_reason: null,
        completed_at: completedAttempt.completed_at,
      })
    );
  });

  it('returns false without mutation when the dispatch reservation changed', async () => {
    const reservationId = crypto.randomUUID();
    const reviewId = await insertReview('queued', {
      dispatch_reservation_id: reservationId,
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });

    await expect(
      failReservedQueuedReview(reviewId, crypto.randomUUID(), 'Dispatch failed', 'upstream_error')
    ).resolves.toBe(false);

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored).toEqual(
      expect.objectContaining({
        status: 'queued',
        dispatch_reservation_id: reservationId,
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
    const storedAttempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt.id),
    });
    expect(storedAttempt).toEqual(
      expect.objectContaining({
        status: 'running',
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
  });

  it('rolls back the parent review when an attempt write is rejected', async () => {
    const reservationId = crypto.randomUUID();
    const reviewId = await insertReview('queued', {
      dispatch_reservation_id: reservationId,
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });

    try {
      await db.execute(sql`
        CREATE FUNCTION test_reject_fail_reserved_attempt() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'attempt write rejected by test trigger';
        END;
        $$ LANGUAGE plpgsql
      `);
      await db.execute(sql`
        CREATE TRIGGER test_reject_fail_reserved_attempt
        BEFORE UPDATE ON cloud_agent_code_review_attempts
        FOR EACH ROW WHEN (NEW.status = 'failed')
        EXECUTE FUNCTION test_reject_fail_reserved_attempt()
      `);

      await expect(
        failReservedQueuedReview(
          reviewId,
          reservationId,
          'Dispatch failed: upstream unavailable',
          'upstream_error'
        )
      ).rejects.toMatchObject({
        cause: expect.objectContaining({ message: 'attempt write rejected by test trigger' }),
      });
    } finally {
      await db.execute(sql`
        DROP TRIGGER IF EXISTS test_reject_fail_reserved_attempt ON cloud_agent_code_review_attempts
      `);
      await db.execute(sql`DROP FUNCTION IF EXISTS test_reject_fail_reserved_attempt()`);
    }

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored).toEqual(
      expect.objectContaining({
        status: 'queued',
        dispatch_reservation_id: reservationId,
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
    const storedAttempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt.id),
    });
    expect(storedAttempt).toEqual(
      expect.objectContaining({
        status: 'running',
        error_message: null,
        terminal_reason: null,
        completed_at: null,
      })
    );
  });

  it('creates a failed billing attempt when the reserved review has no attempt yet', async () => {
    const reservationId = crypto.randomUUID();
    const reviewId = await insertReview('queued', {
      dispatch_reservation_id: reservationId,
    });

    await expect(
      failReservedQueuedReview(
        reviewId,
        reservationId,
        'Insufficient credits for code review',
        'billing',
        { createAttemptIfMissing: true }
      )
    ).resolves.toBe(true);

    const attempts = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.code_review_id, reviewId));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toEqual(
      expect.objectContaining({
        attempt_number: 1,
        status: 'failed',
        error_message: 'Insufficient credits for code review',
        terminal_reason: 'billing',
        completed_at: expect.any(String),
      })
    );
  });
});

describe('recordGitLabRunningStatus', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview() {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: 'commit-a',
        status: 'running',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  it('stores the confirmed running commit and attempt, and replaces them for a new commit', async () => {
    const reviewId = await insertReview();
    const firstAttemptId = '00000000-0000-0000-0000-0000000000a1';
    const secondAttemptId = '00000000-0000-0000-0000-0000000000b2';

    await recordGitLabRunningStatus({
      codeReviewId: reviewId,
      attemptId: firstAttemptId,
      sha: 'commit-a',
    });

    let stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.gitlab_running_status_sha).toBe('commit-a');
    expect(stored?.gitlab_running_status_attempt_id).toBe(firstAttemptId);

    await recordGitLabRunningStatus({
      codeReviewId: reviewId,
      attemptId: secondAttemptId,
      sha: 'commit-b',
    });

    stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.gitlab_running_status_sha).toBe('commit-b');
    expect(stored?.gitlab_running_status_attempt_id).toBe(secondAttemptId);
  });

  it('reports one stable event without bound parameters when the write fails', async () => {
    mockCaptureMessage.mockClear();
    const inventedAttemptId = '00000000-0000-0000-0000-0000000000ff';

    await expect(
      recordGitLabRunningStatus({
        codeReviewId: 'invented-not-a-uuid',
        attemptId: inventedAttemptId,
        sha: sha('invented-sha-9c1f'),
      })
    ).rejects.toThrow();

    expect(mockCaptureMessage).toHaveBeenCalledWith(
      'Code review GitLab running status confirmation failed',
      { level: 'error', tags: { operation: 'recordGitLabRunningStatus' } }
    );
    const serialized = JSON.stringify(mockCaptureMessage.mock.calls);
    expect(serialized).not.toContain(sha('invented-sha-9c1f'));
    expect(serialized).not.toContain('invented-not-a-uuid');
    expect(serialized).not.toContain(inventedAttemptId);
  });
});

describe('recordCodeReviewAttemptPublicationStatus', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReviewWithAttempt() {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        status: 'completed',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return createCodeReviewAttempt({ codeReviewId: review.id, status: 'completed' });
  }

  it('stores the first publication status and leaves it on a later write', async () => {
    const attempt = await insertReviewWithAttempt();

    await expect(recordCodeReviewAttemptPublicationStatus(attempt.id, 'published')).resolves.toBe(
      'recorded'
    );
    await expect(recordCodeReviewAttemptPublicationStatus(attempt.id, 'unknown')).resolves.toBe(
      'already_recorded'
    );

    const stored = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt.id),
    });
    expect(stored?.publication_status).toBe('published');
  });

  it('reports a failed write and leaves publication status null when the check constraint rejects it', async () => {
    const attempt = await insertReviewWithAttempt();

    await expect(
      recordCodeReviewAttemptPublicationStatus(
        attempt.id,
        'not-a-status' as CodeReviewPublicationStatus
      )
    ).resolves.toBe('write_failed');

    const stored = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt.id),
    });
    expect(stored?.publication_status).toBeNull();
  });
});

describe('listCodeReviews narrows the list DTO', () => {
  let testUser: User;
  let integrationId: string;
  const createdReviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `narrow-list-${Date.now()}`,
        platform_account_id: 'narrow-list',
        platform_account_login: 'narrow-list',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) {
      throw new Error('Expected narrow-list integration');
    }
    integrationId = integration.id;
  });

  afterAll(async () => {
    for (const id of createdReviewIds) {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, id));
    }
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function createReviewWithHeavyFields(
    identity: { prNumber?: number; headSha?: string } = {}
  ) {
    const prNumber = identity.prNumber ?? 61;
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId: integrationId,
      repoFullName: `${REPO}-narrow-list`,
      prNumber,
      prUrl: `https://github.com/${REPO}-narrow-list/pull/${prNumber}`,
      prTitle: 'narrow list DTO',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/narrow-list',
      headSha: identity.headSha ?? sha('narrow-list-head-sha'),
      platform: 'github',
    });
    createdReviewIds.push(reviewId);
    await db
      .update(cloud_agent_code_reviews)
      .set({
        council_result: {
          decision: 'pass',
          aggregationStrategy: 'unanimous',
          specialists: [],
        } as CodeReviewCouncilResult,
        manual_config: {
          outputMode: 'kilo',
          instructions: null,
          agentConfig: { model_slug: 'test-model' },
        } as ManualCodeReviewConfig,
        previous_summary_body: 'previous summary body',
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    return reviewId;
  }

  it('omits heavy JSONB and text fields from list rows', async () => {
    const reviewId = await createReviewWithHeavyFields();

    const rows = await listCodeReviews({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      limit: 50,
      offset: 0,
    });

    const row = rows.find(r => r.id === reviewId);
    expect(row).toBeDefined();
    if (!row) {
      throw new Error('Expected narrow-list row');
    }
    expect(row).not.toHaveProperty('council_result');
    expect(row).not.toHaveProperty('manual_config');
    expect(row).not.toHaveProperty('previous_summary_body');
    expect(row).not.toHaveProperty('repository_review_instructions_imports');

    const {
      council_result: _councilResult,
      manual_config: _manualConfig,
      previous_summary_body: _previousSummaryBody,
      repository_review_instructions_imports: _repositoryReviewInstructionsImports,
      ...listColumns
    } = getTableColumns(cloud_agent_code_reviews);
    expect(Object.keys(row).sort()).toEqual(Object.keys(listColumns).sort());
  });

  it('keeps council_result available to the detail getter', async () => {
    const reviewId = await createReviewWithHeavyFields();

    const councilResult = await getCodeReviewCouncilResult(reviewId);

    expect(councilResult).toEqual({
      decision: 'pass',
      aggregationStrategy: 'unanimous',
      specialists: [],
    });
  });

  it('omits heavy fields from existing-review lookups and returns them as null', async () => {
    const headSha = sha('narrow-list-existing-lookup-head-sha');
    const reviewId = await createReviewWithHeavyFields({ prNumber: 62, headSha });

    const review = await findExistingReview(
      {
        owner: { type: 'user', id: testUser.id, userId: testUser.id },
        platform: 'github',
        repoFullName: `${REPO}-narrow-list`,
        prNumber: 62,
      },
      headSha
    );

    expect(review?.id).toBe(reviewId);
    expect(review?.council_result).toBeNull();
    expect(review?.previous_summary_body).toBeNull();
    expect(review?.repository_review_instructions_imports).toBeNull();
  });
});

describe('claimCodeReviewAttemptPublicationOutcome', () => {
  async function createAttempt(): Promise<{
    reviewId: string;
    attemptId: string;
    userId: string;
  }> {
    const user = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `publication-outcome-${Date.now()}-${Math.random()}`,
        platform_account_id: `publication-outcome-account`,
        platform_account_login: `publication-outcome-account`,
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) throw new Error('Expected publication outcome integration');
    const repoFullName = `${REPO}-publication-outcome-${Math.random()}`;
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: user.id, userId: user.id },
      platformIntegrationId: integration.id,
      repoFullName,
      prNumber: 33,
      prUrl: `https://github.com/${repoFullName}/pull/33`,
      prTitle: 'publication outcome',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/publication-outcome',
      headSha: sha(`publication-outcome-${Math.random()}`),
      platform: 'github',
    });
    const attempt = await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'queued' });
    return { reviewId, attemptId: attempt.id, userId: user.id };
  }

  async function listRow(reviewId: string, userId: string) {
    const rows = await listCodeReviews({
      owner: { type: 'user', id: userId, userId },
      limit: 50,
      offset: 0,
    });
    const row = rows.find(r => r.id === reviewId);
    if (!row) throw new Error('Expected publication outcome list row');
    return row;
  }

  it('records once, writes the review sentence, and treats a later claim as already recorded', async () => {
    const { reviewId, attemptId, userId } = await createAttempt();

    await expect(
      claimCodeReviewAttemptPublicationOutcome({
        attemptId,
        reviewId,
        status: CodeReviewPublicationStatus.Missing,
        sentence: 'not published',
      })
    ).resolves.toBe('recorded');
    await expect(getCodeReviewAttemptPublicationStatus(attemptId)).resolves.toBe('missing');
    expect((await listRow(reviewId, userId)).error_message).toBe('not published');

    await expect(
      claimCodeReviewAttemptPublicationOutcome({
        attemptId,
        reviewId,
        status: CodeReviewPublicationStatus.Published,
        sentence: null,
      })
    ).resolves.toBe('already_recorded');
    await expect(getCodeReviewAttemptPublicationStatus(attemptId)).resolves.toBe('missing');
    expect((await listRow(reviewId, userId)).error_message).toBe('not published');
  });

  it('records published without a sentence', async () => {
    const { reviewId, attemptId, userId } = await createAttempt();

    await expect(
      claimCodeReviewAttemptPublicationOutcome({
        attemptId,
        reviewId,
        status: CodeReviewPublicationStatus.Published,
        sentence: null,
      })
    ).resolves.toBe('recorded');
    expect((await listRow(reviewId, userId)).error_message).toBeNull();
  });

  it('does not overwrite an existing review error message', async () => {
    const { reviewId, attemptId } = await createAttempt();
    await db
      .update(cloud_agent_code_reviews)
      .set({ error_message: 'preexisting' })
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    await expect(
      claimCodeReviewAttemptPublicationOutcome({
        attemptId,
        reviewId,
        status: CodeReviewPublicationStatus.Unknown,
        sentence: 'not verified',
      })
    ).resolves.toBe('recorded');
    const [stored] = await db
      .select({ error: cloud_agent_code_reviews.error_message })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(stored?.error).toBe('preexisting');
  });

  it('rolls back the attempt status when the review sentence write fails', async () => {
    const { attemptId } = await createAttempt();

    await expect(
      claimCodeReviewAttemptPublicationOutcome({
        attemptId,
        reviewId: 'not-a-uuid',
        status: CodeReviewPublicationStatus.Missing,
        sentence: 'not published',
      })
    ).resolves.toBe('write_failed');
    await expect(getCodeReviewAttemptPublicationStatus(attemptId)).resolves.toBeNull();
  });
});

describe('failCodeReviewAttemptAndParentForMissingPublication', () => {
  async function createReviewAndAttempt(
    overrides: {
      reviewStatus?: string;
      reviewTerminalReason?: string | null;
      attemptSessionId?: string | null;
      attemptCliSessionId?: string | null;
    } = {}
  ): Promise<{ reviewId: string; attemptId: string }> {
    const user = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `missing-publication-${Date.now()}-${Math.random()}`,
        platform_account_id: 'missing-publication-account',
        platform_account_login: 'missing-publication-account',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) throw new Error('Expected missing-publication integration');

    const repoFullName = `${REPO}-missing-publication-${Math.random()}`;
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: user.id, userId: user.id },
      platformIntegrationId: integration.id,
      repoFullName,
      prNumber: 44,
      prUrl: `https://github.com/${repoFullName}/pull/44`,
      prTitle: 'missing publication',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/missing-publication',
      headSha: sha(`missing-publication-${Math.random()}`),
      platform: 'github',
    });

    await db
      .update(cloud_agent_code_reviews)
      .set({
        status: overrides.reviewStatus ?? 'running',
        terminal_reason: overrides.reviewTerminalReason ?? null,
      })
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: overrides.attemptSessionId ?? undefined,
      cliSessionId: overrides.attemptCliSessionId ?? undefined,
    });

    return { reviewId, attemptId: attempt.id };
  }

  const SENTENCE = 'The review finished, but its summary was not published to the merge request.';

  it('fails the parent and the accepted attempt with a write-once missing publication', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt({
      attemptSessionId: 'agent-1',
    });

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        sessionId: 'agent-1',
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('applied');

    const [review] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('failed');
    expect(review?.terminal_reason).toBe('review_summary_not_published');
    expect(review?.error_message).toBe(SENTENCE);

    const attempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attemptId),
    });
    expect(attempt?.status).toBe('failed');
    expect(attempt?.terminal_reason).toBe('review_summary_not_published');
    expect(attempt?.publication_status).toBe('missing');
  });

  it('returns terminal without mutation when the parent is already terminal', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt({ reviewStatus: 'failed' });

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('terminal');

    const attempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attemptId),
    });
    expect(attempt?.status).toBe('running');
    expect(attempt?.publication_status).toBeNull();
  });

  it('returns stale without mutation when the explicit attempt id is not the latest', async () => {
    const { reviewId } = await createReviewAndAttempt();

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId: '00000000-0000-0000-0000-0000000000ff',
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('stale');

    const [review] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('running');
  });

  it('returns stale without mutation when the stored session has moved', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt({ attemptSessionId: 'agent-1' });

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        sessionId: 'agent-2',
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('stale');

    const [review] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('running');
  });

  it('returns stale without mutation when the stored CLI session has moved', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt({ attemptCliSessionId: 'cli-1' });

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        cliSessionId: 'cli-2',
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('stale');

    const [review] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('running');
  });

  it('returns terminal without mutation when the latest attempt is already terminal', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt();
    await db
      .update(cloud_agent_code_review_attempts)
      .set({ status: 'failed' })
      .where(eq(cloud_agent_code_review_attempts.id, attemptId));

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('terminal');

    const [review] = await db
      .select({ status: cloud_agent_code_reviews.status })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('running');

    const attempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attemptId),
    });
    expect(attempt?.publication_status).toBeNull();
  });

  it('rolls the parent CAS back when the guarded publication write matches no row', async () => {
    const { reviewId, attemptId } = await createReviewAndAttempt();
    await db
      .update(cloud_agent_code_review_attempts)
      .set({ publication_status: CodeReviewPublicationStatus.Published })
      .where(eq(cloud_agent_code_review_attempts.id, attemptId));

    await expect(
      failCodeReviewAttemptAndParentForMissingPublication({
        codeReviewId: reviewId,
        attemptId,
        errorMessage: SENTENCE,
      })
    ).resolves.toBe('write_failed');

    const [review] = await db
      .select({
        status: cloud_agent_code_reviews.status,
        reason: cloud_agent_code_reviews.terminal_reason,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    expect(review?.status).toBe('running');
    expect(review?.reason).toBeNull();

    const attempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attemptId),
    });
    expect(attempt?.status).toBe('running');
    expect(attempt?.publication_status).toBe('published');
  });
});

describe('settleCancelledReviews batched ledger settlement', () => {
  let testUser: User;
  let integrationId: string;
  let prCounter = 0;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
    const [integration] = await db
      .insert(platform_integrations)
      .values({
        owned_by_user_id: testUser.id,
        platform: 'github',
        integration_type: 'app',
        platform_installation_id: `settle-batch-${Date.now()}`,
        platform_account_id: 'settle-batch',
        platform_account_login: 'settle-batch',
        repository_access: 'all',
        integration_status: 'active',
      })
      .returning({ id: platform_integrations.id });
    if (!integration) throw new Error('Expected settle-batch integration');
    integrationId = integration.id;
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db.delete(operation_ledgers).where(
      inArray(
        operation_ledgers.operation_key,
        reviewIds.map(id => `review:${id}`)
      )
    );
    const distinctIds = [testUser.google_user_email, testUser.id].filter((value): value is string =>
      Boolean(value)
    );
    await db
      .delete(analytics_event_outbox)
      .where(inArray(analytics_event_outbox.distinct_id, distinctIds));
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(platform_integrations).where(eq(platform_integrations.id, integrationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function createReview(triggerSource?: 'manual' | 'webhook') {
    const prNumber = ++prCounter;
    const id = await createCodeReview({
      owner: { type: 'user', id: testUser.id, userId: testUser.id },
      platformIntegrationId: integrationId,
      repoFullName: `${REPO}-settle-batch`,
      prNumber,
      prUrl: `https://github.com/${REPO}-settle-batch/pull/${prNumber}`,
      prTitle: 'settle batch',
      prAuthor: 'octocat',
      baseRef: 'main',
      headRef: 'feature/settle-batch',
      headSha: crypto.randomUUID().replaceAll('-', '').padEnd(40, '0').slice(0, 40),
      platform: 'github',
      triggerSource,
    });
    reviewIds.push(id);
    return id;
  }

  async function readOutboxProperties() {
    const distinctIds = [testUser.google_user_email, testUser.id].filter((value): value is string =>
      Boolean(value)
    );
    const rows = await db
      .select({ properties: analytics_event_outbox.properties })
      .from(analytics_event_outbox)
      .where(inArray(analytics_event_outbox.distinct_id, distinctIds));
    return rows.map(row => row.properties as { intent: string; outcome: string });
  }

  it('settles multiple cancelled reviews with one batched lookup and one settle statement', async () => {
    const manualId = await createReview('manual');
    const webhookId = await createReview('webhook');
    const legacyId = await createReview();
    const rows = [
      { id: manualId, triggerSource: 'manual' },
      { id: webhookId, triggerSource: 'webhook' },
      { id: legacyId, triggerSource: null },
    ];

    const { result, queryCount } = await measureQueryCount(() =>
      settleCancelledReviews(rows, 'superseded')
    );

    expect(result).toBeUndefined();
    expect(queryCount).toBe(2);

    const ledgers = await db
      .select({ operationKey: operation_ledgers.operation_key, status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(
        inArray(
          operation_ledgers.operation_key,
          rows.map(row => `review:${row.id}`)
        )
      );
    expect(ledgers).toHaveLength(3);
    expect(ledgers.every(row => row.status === 'superseded')).toBe(true);

    const properties = await readOutboxProperties();
    expect(properties).toHaveLength(3);
    expect(properties.map(item => item.outcome)).toEqual([
      'superseded',
      'superseded',
      'superseded',
    ]);
    expect(properties.map(item => item.intent).sort()).toEqual(['manual', 'manual', 'webhook']);
  });

  it('performs zero queries for an empty list and keeps single-review settling on the single-row path', async () => {
    const empty = await measureQueryCount(() => settleCancelledReviews([], 'superseded'));
    expect(empty.queryCount).toBe(0);

    const reviewId = await createReview('webhook');
    const rows = [{ id: reviewId, triggerSource: 'webhook' }];
    const { queryCount } = await measureQueryCount(() =>
      settleCancelledReviews(rows, 'user_cancelled')
    );

    expect(queryCount).toBe(2);
    const [ledger] = await db
      .select({ status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${reviewId}`));
    expect(ledger?.status).toBe('no_op');
    await expect(readOutboxProperties()).resolves.toEqual([
      expect.objectContaining({ intent: 'webhook', outcome: 'no_op' }),
    ]);
  });

  it('accepts minimal settled-review rows at the type level', () => {
    const dir = mkdtempSync(join(tmpdir(), 'settle-cancelled-typecheck-'));
    try {
      writeFileSync(
        join(dir, 'fixture.ts'),
        [
          `import { settleCancelledReviews } from ${JSON.stringify(resolve(__dirname, 'code-reviews'))};`,
          "settleCancelledReviews([{ id: 'review-id', triggerSource: null }], 'superseded');",
          "settleCancelledReviews([{ id: 'review-id', triggerSource: 'manual' }], 'user_cancelled');",
          '// @ts-expect-error rows must provide id and triggerSource',
          "settleCancelledReviews([{ id: 'review-id' }], 'superseded');",
          '',
        ].join('\n')
      );
      writeFileSync(
        join(dir, 'tsconfig.json'),
        JSON.stringify({
          extends: resolve(__dirname, '../../../../tsconfig.json'),
          compilerOptions: { incremental: false, noEmit: true },
          include: ['./fixture.ts'],
          exclude: ['node_modules', '.next'],
        })
      );
      execFileSync(
        resolve(__dirname, '../../../../node_modules/.bin/tsc'),
        ['-p', join(dir, 'tsconfig.json')],
        { timeout: 60_000 }
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('skips missing admit rows while settling the present reviews', async () => {
    const presentId = await createReview('manual');
    const missingId = crypto.randomUUID();
    const rows = [
      { id: presentId, triggerSource: 'manual' },
      { id: missingId, triggerSource: 'manual' },
    ];

    await expect(settleCancelledReviews(rows, 'superseded')).resolves.toBeUndefined();

    const [missingLedger] = await db
      .select({ id: operation_ledgers.id })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.operation_key, `review:${missingId}`));
    expect(missingLedger).toBeUndefined();
    await expect(readOutboxProperties()).resolves.toEqual([
      expect.objectContaining({ intent: 'manual', outcome: 'superseded' }),
    ]);
  });
});

describe('code review status writes', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(
    overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
  ) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        ...overrides,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  async function readReview(reviewId: string) {
    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    if (!stored) throw new Error('Expected stored review');
    return stored;
  }

  it('maps every optional field to its column and stamps started_at for a running review', async () => {
    const reviewId = await insertReview();

    await updateCodeReviewStatus(reviewId, 'running', {
      sessionId: 'agent_status_fields',
      cliSessionId: 'ses_status_fields',
      errorMessage: 'still going',
      terminalReason: 'timeout',
      agentVersion: 'v2',
      model: 'anthropic/claude-sonnet-4.6',
      totalTokensIn: 1200,
      totalTokensOut: 340,
      totalCostMusd: 5678,
    });

    const stored = await readReview(reviewId);
    expect(stored.status).toBe('running');
    expect(stored.session_id).toBe('agent_status_fields');
    expect(stored.cli_session_id).toBe('ses_status_fields');
    expect(stored.error_message).toBe('still going');
    expect(stored.terminal_reason).toBe('timeout');
    expect(stored.agent_version).toBe('v2');
    expect(stored.model).toBe('anthropic/claude-sonnet-4.6');
    expect(stored.total_tokens_in).toBe(1200);
    expect(stored.total_tokens_out).toBe(340);
    expect(stored.total_cost_musd).toBe(5678);
    expect(stored.started_at).not.toBeNull();
    expect(stored.completed_at).toBeNull();
  });

  it('maps the same columns and stamps completed_at for a terminal review', async () => {
    const reviewId = await insertReview();

    await expect(
      updateCodeReviewStatusIfNonTerminal(reviewId, 'failed', {
        sessionId: 'agent_status_failed',
        cliSessionId: 'ses_status_failed',
        errorMessage: 'gateway refused',
        terminalReason: 'upstream_error',
        agentVersion: 'v2',
        model: 'openai/gpt-5',
        totalTokensIn: 10,
        totalTokensOut: 20,
        totalCostMusd: 30,
      })
    ).resolves.toBe(true);

    const stored = await readReview(reviewId);
    expect(stored.status).toBe('failed');
    expect(stored.session_id).toBe('agent_status_failed');
    expect(stored.cli_session_id).toBe('ses_status_failed');
    expect(stored.error_message).toBe('gateway refused');
    expect(stored.terminal_reason).toBe('upstream_error');
    expect(stored.agent_version).toBe('v2');
    expect(stored.model).toBe('openai/gpt-5');
    expect(stored.total_tokens_in).toBe(10);
    expect(stored.total_tokens_out).toBe(20);
    expect(stored.total_cost_musd).toBe(30);
    expect(stored.started_at).toBeNull();
    expect(stored.completed_at).not.toBeNull();
  });

  it('returns the committed usage fields from the completion status update', async () => {
    const reviewId = await insertReview();

    const result = await updateCodeReviewStatusIfNonTerminalForCompletion(reviewId, 'completed', {
      cliSessionId: 'ses_completion_usage',
      model: 'openai/gpt-5',
      totalTokensIn: 10,
      totalTokensOut: 20,
    });

    const stored = await readReview(reviewId);
    expect(result).toEqual({
      updated: true,
      committedUsage: {
        cli_session_id: stored.cli_session_id,
        completed_at: stored.completed_at,
        model: stored.model,
        total_tokens_in: stored.total_tokens_in,
        total_tokens_out: stored.total_tokens_out,
      },
    });
    expect(result.updated && result.committedUsage.cli_session_id).toBe('ses_completion_usage');
    expect(result.updated && result.committedUsage.completed_at).not.toBeNull();

    await expect(
      updateCodeReviewStatusIfNonTerminalForCompletion(reviewId, 'completed')
    ).resolves.toEqual({ updated: false });
  });

  it('keeps caller-supplied timestamps and refuses a write past a terminal status', async () => {
    const startedAt = new Date('2026-01-02T03:04:05.000Z');
    const completedAt = new Date('2026-01-02T04:05:06.000Z');
    const reviewId = await insertReview();

    await updateCodeReviewStatus(reviewId, 'running', { startedAt });
    await updateCodeReviewStatus(reviewId, 'completed', { completedAt });

    const completed = await readReview(reviewId);
    expect(new Date(completed.started_at ?? '').toISOString()).toBe(startedAt.toISOString());
    expect(new Date(completed.completed_at ?? '').toISOString()).toBe(completedAt.toISOString());

    await expect(updateCodeReviewStatusIfNonTerminal(reviewId, 'running')).resolves.toBe(false);

    const unchanged = await readReview(reviewId);
    expect(unchanged.status).toBe('completed');
  });

  it('updates the attempt and parent together only while both are claimable', async () => {
    const reviewId = await insertReview({
      status: 'queued',
      dispatch_reservation_id: 'reservation-1',
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-atomic',
    });
    const otherReviewId = await insertReview({ status: 'running' });
    const wrongReviewAttempt = await createCodeReviewAttempt({
      codeReviewId: otherReviewId,
      status: 'running',
      sessionId: 'agent-other',
    });
    const terminalAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      errorMessage: 'already terminal',
      terminalReason: 'sandbox_error',
    });

    await expect(
      updateCodeReviewAttemptAndStatusIfNonTerminal({
        codeReviewId: reviewId,
        attemptId: wrongReviewAttempt.id,
        status: 'failed',
        updates: { errorMessage: 'wrong review', terminalReason: 'sandbox_error' },
        dispatchReservationId: 'reservation-1',
      })
    ).resolves.toBe(false);
    await expect(
      updateCodeReviewAttemptAndStatusIfNonTerminal({
        codeReviewId: reviewId,
        attemptId: terminalAttempt.id,
        status: 'failed',
        updates: { errorMessage: 'terminal', terminalReason: 'sandbox_error' },
        dispatchReservationId: 'reservation-1',
      })
    ).resolves.toBe(false);
    await expect(
      updateCodeReviewAttemptAndStatusIfNonTerminal({
        codeReviewId: reviewId,
        attemptId: attempt.id,
        status: 'failed',
        updates: { errorMessage: 'lost reservation', terminalReason: 'sandbox_error' },
        dispatchReservationId: 'wrong-reservation',
      })
    ).resolves.toBe(false);

    const unchangedReview = await readReview(reviewId);
    expect(unchangedReview.status).toBe('queued');
    expect(unchangedReview.session_id).toBeNull();
    expect(unchangedReview.terminal_reason).toBeNull();
    const unchangedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(unchangedAttempt?.status).toBe('running');
    expect(unchangedAttempt?.error_message).toBeNull();
    const unchangedWrong = await getCodeReviewAttemptForReview(
      otherReviewId,
      wrongReviewAttempt.id
    );
    expect(unchangedWrong?.status).toBe('running');
    const unchangedTerminal = await getCodeReviewAttemptForReview(reviewId, terminalAttempt.id);
    expect(unchangedTerminal?.status).toBe('failed');
    expect(unchangedTerminal?.error_message).toBe('already terminal');

    await expect(
      updateCodeReviewAttemptAndStatusIfNonTerminal({
        codeReviewId: reviewId,
        attemptId: attempt.id,
        status: 'failed',
        updates: {
          sessionId: 'agent-atomic',
          cliSessionId: 'ses-atomic',
          errorMessage: 'shared transition',
          terminalReason: 'sandbox_error',
        },
        dispatchReservationId: 'reservation-1',
      })
    ).resolves.toBe(true);

    const failedReview = await readReview(reviewId);
    expect(failedReview.status).toBe('failed');
    expect(failedReview.session_id).toBe('agent-atomic');
    expect(failedReview.cli_session_id).toBe('ses-atomic');
    expect(failedReview.error_message).toBe('shared transition');
    expect(failedReview.terminal_reason).toBe('sandbox_error');
    const failedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(failedAttempt?.status).toBe('failed');
    expect(failedAttempt?.session_id).toBe('agent-atomic');
    expect(failedAttempt?.cli_session_id).toBe('ses-atomic');
    expect(failedAttempt?.error_message).toBe('shared transition');
    expect(failedAttempt?.terminal_reason).toBe('sandbox_error');
    expect(failedAttempt?.completed_at).not.toBeNull();
  });

  it('commits callback attempt and parent updates atomically and rolls back a lost attempt CAS', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-callback',
    });

    const transitioned = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'completed',
      sessionId: 'agent-callback',
      cliSessionId: 'ses-callback',
      completedAt: new Date('2026-02-03T04:05:06.000Z'),
      parent: {
        updates: {
          sessionId: 'agent-callback',
          cliSessionId: 'ses-callback',
          completedAt: new Date('2026-02-03T04:05:06.000Z'),
        },
      },
    });
    expect(transitioned.outcome).toBe('updated');
    expect(transitioned.committedUsage?.cli_session_id).toBe('ses-callback');

    const completedReview = await readReview(reviewId);
    expect(completedReview.status).toBe('completed');
    expect(completedReview.cli_session_id).toBe('ses-callback');
    const completedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(completedAttempt?.status).toBe('completed');
    expect(completedAttempt?.cli_session_id).toBe('ses-callback');

    const secondReviewId = await insertReview({ status: 'running' });
    const failedAttempt = await createCodeReviewAttempt({
      codeReviewId: secondReviewId,
      status: 'failed',
      errorMessage: 'already terminal',
      terminalReason: 'sandbox_error',
    });
    const runningAttempt = await createCodeReviewAttempt({
      codeReviewId: secondReviewId,
      status: 'running',
      sessionId: 'agent-second',
    });

    const staleSuperseded = await transitionCodeReviewCallback({
      codeReviewId: secondReviewId,
      attemptId: failedAttempt.id,
      status: 'failed',
      errorMessage: 'late callback',
      terminalReason: 'superseded',
      parent: { updates: { errorMessage: 'late callback', terminalReason: 'superseded' } },
    });
    expect(staleSuperseded.outcome).toBe('stale-attempt');

    const rolledBack = await transitionCodeReviewCallback({
      codeReviewId: secondReviewId,
      attemptId: runningAttempt.id,
      status: 'failed',
      errorMessage: 'lost reservation',
      terminalReason: 'sandbox_error',
      parent: {
        updates: { errorMessage: 'lost reservation', terminalReason: 'sandbox_error' },
        dispatchReservationId: 'reservation-missing',
      },
    });
    expect(rolledBack.outcome).toBe('parent-not-claimed');

    const unchangedReview = await readReview(secondReviewId);
    expect(unchangedReview.status).toBe('running');
    expect(unchangedReview.error_message).toBeNull();
    const unchangedRunningAttempt = await getCodeReviewAttemptForReview(
      secondReviewId,
      runningAttempt.id
    );
    expect(unchangedRunningAttempt?.status).toBe('running');
    expect(unchangedRunningAttempt?.error_message).toBeNull();
    const unchangedFailedAttempt = await getCodeReviewAttemptForReview(
      secondReviewId,
      failedAttempt.id
    );
    expect(unchangedFailedAttempt?.status).toBe('failed');
    expect(unchangedFailedAttempt?.error_message).toBe('already terminal');
  });

  it('rejects a wrong-review attempt id without changing either review or attempt', async () => {
    const reviewId = await insertReview({ status: 'running' });
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-own',
    });
    const otherReviewId = await insertReview({ status: 'running' });
    const otherAttempt = await createCodeReviewAttempt({
      codeReviewId: otherReviewId,
      status: 'running',
      sessionId: 'agent-other',
    });

    await expect(
      transitionCodeReviewCallback({
        codeReviewId: reviewId,
        attemptId: otherAttempt.id,
        status: 'failed',
        errorMessage: 'wrong review',
        terminalReason: 'sandbox_error',
        parent: { updates: { errorMessage: 'wrong review', terminalReason: 'sandbox_error' } },
      })
    ).rejects.toThrow(/not found for review/);

    expect((await readReview(reviewId)).status).toBe('running');
    expect((await readReview(otherReviewId)).status).toBe('running');
    const unchangedOther = await getCodeReviewAttemptForReview(otherReviewId, otherAttempt.id);
    expect(unchangedOther?.status).toBe('running');
    expect(unchangedOther?.error_message).toBeNull();
  });

  it('rolls back the attempt update when a stale session is detected', async () => {
    const reviewId = await insertReview({ status: 'running', session_id: 'agent-new' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-new',
    });

    const stale = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'completed',
      sessionId: 'agent-old',
      parent: { updates: { sessionId: 'agent-old' } },
    });

    expect(stale.outcome).toBe('stale-session');
    const review = await readReview(reviewId);
    expect(review.status).toBe('running');
    expect(review.session_id).toBe('agent-new');
    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.session_id).toBe('agent-new');
  });

  it('rotates the latest attempt session for a claimed running callback on a reused attempt', async () => {
    const reviewId = await insertReview({ status: 'running', session_id: 'agent-first' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-first',
    });

    const rotated = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'running',
      sessionId: 'agent-replacement',
      parent: { updates: { sessionId: 'agent-replacement' } },
    });
    expect(rotated.outcome).toBe('updated');
    const runningReview = await readReview(reviewId);
    expect(runningReview.status).toBe('running');
    expect(runningReview.session_id).toBe('agent-replacement');
    const rotatedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(rotatedAttempt?.status).toBe('running');
    expect(rotatedAttempt?.session_id).toBe('agent-replacement');

    const completed = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'completed',
      sessionId: 'agent-replacement',
      parent: { updates: { sessionId: 'agent-replacement' } },
    });
    expect(completed.outcome).toBe('updated');
    const completedReview = await readReview(reviewId);
    expect(completedReview.status).toBe('completed');
    expect(completedReview.session_id).toBe('agent-replacement');
    const completedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(completedAttempt?.status).toBe('completed');
    expect(completedAttempt?.session_id).toBe('agent-replacement');
  });

  it('rejects a failed callback from a superseded session on a reused attempt', async () => {
    const reviewId = await insertReview({ status: 'running', session_id: 'agent-replacement' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-replacement',
    });

    const stale = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'failed',
      sessionId: 'agent-first',
      errorMessage: 'stale failure',
      terminalReason: 'sandbox_error',
      parent: {
        updates: {
          sessionId: 'agent-first',
          errorMessage: 'stale failure',
          terminalReason: 'sandbox_error',
        },
      },
    });

    expect(stale.outcome).toBe('stale-session');
    const review = await readReview(reviewId);
    expect(review.status).toBe('running');
    expect(review.session_id).toBe('agent-replacement');
    expect(review.error_message).toBeNull();
    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.session_id).toBe('agent-replacement');
    expect(storedAttempt?.error_message).toBeNull();
  });

  it('defers an infra retry attempt without mutating it or the parent', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const source = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
    });
    const retryAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-retry',
      retryOfAttemptId: source.id,
      retryReason: 'infra_failure',
    });

    const deferred = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: retryAttempt.id,
      status: 'failed',
      terminalReason: 'sandbox_error',
      deferInfraRetryAttempt: true,
    });

    expect(deferred.outcome).toBe('retry-attempt');
    expect((await readReview(reviewId)).status).toBe('running');
    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, retryAttempt.id);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.terminal_reason).toBeNull();
  });

  it('claims a normal attempt when infra retry deferral is requested', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-normal',
    });

    const claimed = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'failed',
      errorMessage: 'normal callback',
      terminalReason: 'sandbox_error',
      deferInfraRetryAttempt: true,
    });

    expect(claimed.outcome).toBe('attempt-updated');
    expect(claimed.attempt.status).toBe('failed');
    const stored = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('normal callback');
    expect(stored?.terminal_reason).toBe('sandbox_error');
  });

  it('does not overwrite a terminal attempt when infra retry deferral is requested', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent-terminal',
      errorMessage: 'already failed',
      terminalReason: 'sandbox_error',
    });

    const result = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'cancelled',
      errorMessage: 'late callback',
      terminalReason: 'superseded',
      deferInfraRetryAttempt: true,
      dryRun: true,
    });

    expect(result.outcome).toBe('attempt-not-claimed');
    const stored = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('already failed');
    expect(stored?.terminal_reason).toBe('sandbox_error');
  });

  it('rejects deferred retry attempts that are superseded, terminal, or from a stale session', async () => {
    const supersededReviewId = await insertReview({ status: 'running' });
    const supersededSource = await createCodeReviewAttempt({
      codeReviewId: supersededReviewId,
      status: 'failed',
    });
    const supersededRetry = await createCodeReviewAttempt({
      codeReviewId: supersededReviewId,
      status: 'running',
      sessionId: 'agent-retry-old',
      retryOfAttemptId: supersededSource.id,
      retryReason: 'infra_failure',
    });
    await createCodeReviewAttempt({
      codeReviewId: supersededReviewId,
      status: 'running',
      sessionId: 'agent-retry-new',
    });

    const superseded = await transitionCodeReviewCallback({
      codeReviewId: supersededReviewId,
      attemptId: supersededRetry.id,
      status: 'failed',
      terminalReason: 'sandbox_error',
      deferInfraRetryAttempt: true,
      dryRun: true,
    });
    expect(superseded.outcome).toBe('stale-attempt');

    const terminalReviewId = await insertReview({ status: 'running' });
    const terminalSource = await createCodeReviewAttempt({
      codeReviewId: terminalReviewId,
      status: 'failed',
    });
    const terminalRetry = await createCodeReviewAttempt({
      codeReviewId: terminalReviewId,
      status: 'failed',
      retryOfAttemptId: terminalSource.id,
      retryReason: 'infra_failure',
      terminalReason: 'sandbox_error',
    });

    const terminal = await transitionCodeReviewCallback({
      codeReviewId: terminalReviewId,
      attemptId: terminalRetry.id,
      status: 'failed',
      terminalReason: 'sandbox_error',
      deferInfraRetryAttempt: true,
      dryRun: true,
    });
    expect(terminal.outcome).toBe('attempt-not-claimed');
    expect((await readReview(terminalReviewId)).status).toBe('running');

    const staleSessionReviewId = await insertReview({
      status: 'running',
      session_id: 'agent-new',
    });
    const staleSessionSource = await createCodeReviewAttempt({
      codeReviewId: staleSessionReviewId,
      status: 'failed',
    });
    const staleSessionRetry = await createCodeReviewAttempt({
      codeReviewId: staleSessionReviewId,
      status: 'running',
      sessionId: 'agent-new',
      retryOfAttemptId: staleSessionSource.id,
      retryReason: 'infra_failure',
    });

    const staleSession = await transitionCodeReviewCallback({
      codeReviewId: staleSessionReviewId,
      attemptId: staleSessionRetry.id,
      status: 'failed',
      sessionId: 'agent-old',
      terminalReason: 'sandbox_error',
      deferInfraRetryAttempt: true,
      dryRun: true,
    });
    expect(staleSession.outcome).toBe('stale-session');
    const storedStaleRetry = await getCodeReviewAttemptForReview(
      staleSessionReviewId,
      staleSessionRetry.id
    );
    expect(storedStaleRetry?.status).toBe('running');
    expect(storedStaleRetry?.session_id).toBe('agent-new');
  });

  it('queues the infra retry attempt in the same transaction as the source attempt failure', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const source = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-source',
    });

    const transitioned = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: source.id,
      status: 'failed',
      sessionId: 'agent-source',
      errorMessage: 'source attempt failed',
      terminalReason: 'sandbox_error',
      retryAttempt: { retryReason: 'infra_failure' },
    });

    expect(transitioned.outcome).toBe('attempt-updated');
    expect(transitioned.retryAttemptResult?.outcome).toBe('created');
    if (transitioned.retryAttemptResult?.outcome !== 'created') {
      throw new Error('Expected the retry attempt to be created');
    }
    expect(transitioned.retryAttemptResult.attempt.retry_of_attempt_id).toBe(source.id);
    expect(transitioned.retryAttemptResult.attempt.status).toBe('pending');
    expect((await readReview(reviewId)).status).toBe('running');
    const storedSource = await getCodeReviewAttemptForReview(reviewId, source.id);
    expect(storedSource?.status).toBe('failed');
    expect(storedSource?.error_message).toBe('source attempt failed');
  });

  it('does not advance a running callback past a terminal latest attempt', async () => {
    const reviewId = await insertReview({ status: 'running' });
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      terminalReason: 'sandbox_error',
    });

    const unclaimed = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-new',
      parent: { updates: { sessionId: 'agent-new' } },
    });

    expect(unclaimed.outcome).toBe('attempt-not-claimed');
    const review = await readReview(reviewId);
    expect(review.status).toBe('running');
    expect(review.session_id).toBeNull();
  });

  it('rejects a stale session on a terminal review without mutating the attempt', async () => {
    const reviewId = await insertReview({
      status: 'failed',
      session_id: 'agent-new',
      terminal_reason: 'sandbox_error',
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-new',
    });

    const stale = await transitionCodeReviewCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'completed',
      sessionId: 'agent-old',
    });

    expect(stale.outcome).toBe('stale-session');
    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.session_id).toBe('agent-new');
  });

  it('claims an explicit callback attempt in one guarded statement', async () => {
    const reviewId = await insertReview({ status: 'running' });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-explicit-claim',
    });

    const measured = await measureQueryCount(() =>
      updateCodeReviewAttemptForCallback({
        codeReviewId: reviewId,
        attemptId: attempt.id,
        status: 'completed',
        sessionId: 'agent-explicit-claim',
      })
    );

    expect(measured.result.status).toBe('completed');
    expect(typeof measured.result.completed_at).toBe('string');
    expect(measured.queryCount).toBeLessThanOrEqual(3);
    const storedAttempt = await getCodeReviewAttemptForReview(reviewId, attempt.id);
    expect(storedAttempt?.status).toBe('completed');
  });

  it('transitions an implicit matching attempt without a latest-attempt re-fetch', async () => {
    const reviewId = await insertReview({ status: 'running' });
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-older-attempt',
    });
    const latestAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-latest-attempt',
    });

    const measured = await measureQueryCount(() =>
      transitionCodeReviewCallback({
        codeReviewId: reviewId,
        status: 'completed',
        sessionId: 'agent-latest-attempt',
        parent: { updates: { sessionId: 'agent-latest-attempt' } },
      })
    );

    expect(measured.result.outcome).toBe('updated');
    expect(measured.result.attempt.id).toBe(latestAttempt.id);
    expect(measured.result.latestAttempt?.id).toBe(latestAttempt.id);
    expect(measured.result.latestAttempt?.completed_at).toEqual(expect.any(String));
    expect(measured.queryCount).toBeLessThanOrEqual(6);
  });
});

describe('code review usage writes', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(
    overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
  ) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 2,
        pr_url: `https://github.com/${REPO}/pull/2`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/usage',
        head_sha: `sha-${crypto.randomUUID()}`,
        ...overrides,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  async function readReview(reviewId: string) {
    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    if (!stored) throw new Error('Expected stored review');
    return stored;
  }

  it('lets the billing back-fill replace usage that was already recorded', async () => {
    const reviewId = await insertReview({
      model: 'anthropic/claude-sonnet-4.6',
      total_tokens_in: 1200,
      total_tokens_out: 340,
      total_cost_musd: 56780,
    });
    await backfillCodeReviewUsage(reviewId, {
      totalTokensIn: 2000,
      totalTokensOut: 400,
      totalCostMusd: 90000,
    });

    const stored = await readReview(reviewId);
    expect(stored.model).toBe('anthropic/claude-sonnet-4.6');
    expect(stored.total_tokens_in).toBe(2000);
    expect(stored.total_tokens_out).toBe(400);
    expect(stored.total_cost_musd).toBe(90000);
  });
});

describe('ensureCurrentCodeReviewAttemptFromReview', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(
    overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
  ) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        ...overrides,
      })
      .returning();
    reviewIds.push(review.id);
    return review;
  }

  it('mirrors a running review onto a new attempt', async () => {
    const startedAt = new Date('2026-02-03T04:05:06.000Z');
    const review = await insertReview({
      status: 'running',
      session_id: 'agent_attempt_mirror',
      cli_session_id: 'ses_attempt_mirror',
      started_at: startedAt.toISOString(),
    });

    const attempt = await ensureCurrentCodeReviewAttemptFromReview(review);

    expect(attempt.status).toBe('running');
    expect(attempt.session_id).toBe('agent_attempt_mirror');
    expect(attempt.cli_session_id).toBe('ses_attempt_mirror');
    expect(new Date(attempt.started_at ?? '').toISOString()).toBe(startedAt.toISOString());
  });

  it('throws instead of copying an unexpected persisted status', async () => {
    const review = await insertReview({ status: 'not_a_status' });

    await expect(ensureCurrentCodeReviewAttemptFromReview(review)).rejects.toThrow(
      `Code review ${review.id} has an unexpected persisted status 'not_a_status'`
    );

    await expect(listCodeReviewAttempts(review.id)).resolves.toEqual([]);
  });

  it('throws instead of copying an unexpected persisted terminal reason', async () => {
    const review = await insertReview({
      status: 'failed',
      terminal_reason: 'not_a_reason',
    });

    await expect(ensureCurrentCodeReviewAttemptFromReview(review)).rejects.toThrow(
      `Code review ${review.id} has an unexpected persisted terminal reason 'not_a_reason'`
    );
  });

  it('reconciles a running attempt to the cancelled review state and leaves a terminal attempt alone', async () => {
    const cancelledStartedAt = '2026-02-01T00:00:00.000Z';
    const cancelledCompletedAt = '2026-02-01T01:00:00.000Z';
    const review = await insertReview({
      status: 'cancelled',
      terminal_reason: 'user_cancelled',
      error_message: 'Cancelled by user',
      started_at: cancelledStartedAt,
      completed_at: cancelledCompletedAt,
    });

    // The running attempt must be the latest row: reconciliation only ever repairs
    // the latest attempt.
    const terminalAttempt = await createCodeReviewAttempt({
      codeReviewId: review.id,
      status: 'failed',
      errorMessage: 'startup failed',
      terminalReason: 'sandbox_error',
      completedAt: new Date('2026-01-30T00:00:00.000Z'),
    });
    const runningAttempt = await createCodeReviewAttempt({
      codeReviewId: review.id,
      status: 'running',
      startedAt: new Date('2026-01-31T00:00:00.000Z'),
    });

    const reconciled = await ensureCurrentCodeReviewAttemptFromReview(review);

    expect(reconciled.id).toBe(runningAttempt.id);
    expect(reconciled.status).toBe('cancelled');

    const [storedRunning] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, runningAttempt.id))
      .limit(1);
    expect(storedRunning?.status).toBe('cancelled');
    expect(storedRunning?.terminal_reason).toBe('user_cancelled');
    expect(storedRunning?.error_message).toBe('Cancelled by user');
    expect(new Date(storedRunning?.completed_at ?? '').toISOString()).toBe(cancelledCompletedAt);

    const [storedTerminal] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, terminalAttempt.id))
      .limit(1);
    expect(storedTerminal?.status).toBe('failed');
    expect(storedTerminal?.terminal_reason).toBe('sandbox_error');
    expect(storedTerminal?.error_message).toBe('startup failed');
    expect(new Date(storedTerminal?.completed_at ?? '').toISOString()).toBe(
      '2026-01-30T00:00:00.000Z'
    );
  });

  it('leaves a running attempt untouched while its review is still running', async () => {
    const attemptStartedAt = '2026-02-02T00:00:00.000Z';
    const review = await insertReview({
      status: 'running',
      started_at: '2026-02-01T12:00:00.000Z',
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: review.id,
      status: 'running',
      startedAt: new Date(attemptStartedAt),
    });

    const untouched = await ensureCurrentCodeReviewAttemptFromReview(review);

    expect(untouched.id).toBe(attempt.id);
    expect(untouched.status).toBe('running');

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id))
      .limit(1);
    expect(storedAttempt?.status).toBe('running');
    expect(new Date(storedAttempt?.started_at ?? '').toISOString()).toBe(attemptStartedAt);
  });

  it('does not terminalize a live attempt from a stale terminal review object', async () => {
    // The interleaving `retryFailedCodeReview` can produce: retry A reads the
    // failed review, retry B resets and dispatches a fresh attempt, then A
    // calls this helper holding its stale `failed` row. The re-read inside the
    // helper sees the live review, so A must not rewrite B's attempt.
    const review = await insertReview({
      status: 'failed',
      terminal_reason: 'sandbox_error',
      error_message: 'first run failed',
      completed_at: '2026-02-01T00:00:00.000Z',
    });

    // The attempt A would have found: still in flight under the failed review.
    const liveAttempt = await createCodeReviewAttempt({
      codeReviewId: review.id,
      status: 'running',
      startedAt: new Date('2026-02-01T01:00:00.000Z'),
    });

    // Retry B reset the stored review back to a live state and its attempt
    // carries the fresh session identity.
    await db
      .update(cloud_agent_code_reviews)
      .set({
        status: 'running',
        session_id: 'agent_retry_b',
        cli_session_id: 'ses_retry_b',
        terminal_reason: null,
        updated_at: new Date().toISOString(),
      })
      .where(eq(cloud_agent_code_reviews.id, review.id));

    // A's stale object still claims the review is terminal.
    const staleReview: typeof review = {
      ...review,
      status: 'failed',
      terminal_reason: 'sandbox_error',
      error_message: 'first run failed',
    };

    const attempt = await ensureCurrentCodeReviewAttemptFromReview(staleReview);

    expect(attempt.id).toBe(liveAttempt.id);
    expect(attempt.status).toBe('running');

    const [storedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, liveAttempt.id))
      .limit(1);
    expect(storedAttempt?.status).toBe('running');
    expect(storedAttempt?.terminal_reason).toBeNull();
  });
});

describe('single review cancel', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(
    overrides: Partial<typeof cloud_agent_code_reviews.$inferInsert> = {}
  ) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        ...overrides,
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  async function readReview(reviewId: string) {
    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    if (!stored) throw new Error('Expected stored review');
    return stored;
  }

  it('cancels a queued review, its in-flight attempt and its reservation', async () => {
    const reviewId = await insertReview({
      status: 'queued',
      dispatch_reservation_id: 'reservation-cancelled-locally',
    });
    const attempt = await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'running' });

    await expect(cancelCodeReview(reviewId)).resolves.toBe(true);

    const stored = await readReview(reviewId);
    expect(stored.status).toBe('cancelled');
    expect(stored.terminal_reason).toBe('user_cancelled');
    expect(stored.error_message).toBe('Cancelled by user');
    expect(stored.completed_at).toBeTruthy();
    expect(stored.dispatch_reservation_id).toBeNull();

    const storedAttempt = await db.query.cloud_agent_code_review_attempts.findFirst({
      where: eq(cloud_agent_code_review_attempts.id, attempt.id),
    });
    expect(storedAttempt?.status).toBe('cancelled');
    expect(storedAttempt?.terminal_reason).toBe('user_cancelled');
    expect(storedAttempt?.completed_at).toBeTruthy();

    // Nothing left to move, so a second request reports that it changed no row.
    await expect(cancelCodeReview(reviewId)).resolves.toBe(false);
  });

  it('leaves a review that finished first untouched and reports it did not cancel', async () => {
    const completedAt = '2026-01-02T03:04:05.000Z';
    const reviewId = await insertReview({
      status: 'completed',
      completed_at: completedAt,
      error_message: 'review finished',
    });

    await expect(cancelCodeReview(reviewId)).resolves.toBe(false);

    const stored = await readReview(reviewId);
    expect(stored.status).toBe('completed');
    expect(stored.error_message).toBe('review finished');
    expect(stored.terminal_reason).toBeNull();
    expect(new Date(stored.completed_at ?? '').toISOString()).toBe(completedAt);
  });
});

describe('error message normalization', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview() {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        status: 'running',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  it('stores a callback status error message that held a NUL byte', async () => {
    const reviewId = await insertReview();

    await updateCodeReviewStatusIfNonTerminal(reviewId, 'failed', {
      errorMessage: 'gateway refused\u0000 after 3 attempts',
    });

    const stored = await db.query.cloud_agent_code_reviews.findFirst({
      where: eq(cloud_agent_code_reviews.id, reviewId),
    });
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('gateway refused\ufffd after 3 attempts');
  });

  it('stores a callback attempt error message that held a NUL byte', async () => {
    const reviewId = await insertReview();
    const attempt = await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'running' });

    const updated = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      attemptId: attempt.id,
      status: 'failed',
      errorMessage: 'agent exited\u0000 with code 1',
    });

    expect(updated.error_message).toBe('agent exited\ufffd with code 1');
  });

  it('stores a NUL byte in an error message that arrives before any attempt exists', async () => {
    const reviewId = await insertReview();

    const created = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      status: 'failed',
      errorMessage: 'agent never started\u0000',
    });

    expect(created.error_message).toBe('agent never started\ufffd');
  });
});

describe('updateCodeReviewAttemptForCallback explicit attempts', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview() {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        status: 'running',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    return review.id;
  }

  it('updates an explicit attempt without a prior select', async () => {
    const reviewId = await insertReview();
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: 'agent-verified',
    });
    const selectSpy = jest.spyOn(db, 'select');
    try {
      const updated = await updateCodeReviewAttemptForCallback({
        codeReviewId: reviewId,
        attemptId: attempt.id,
        status: 'failed',
        errorMessage: 'explicit callback',
        terminalReason: 'sandbox_error',
      });

      expect(updated.id).toBe(attempt.id);
      expect(updated.status).toBe('failed');
      expect(updated.error_message).toBe('explicit callback');
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('throws not-found for an attempt that belongs to another review', async () => {
    const reviewId = await insertReview();
    const otherReviewId = await insertReview();
    const foreignAttempt = await createCodeReviewAttempt({
      codeReviewId: otherReviewId,
      status: 'running',
      sessionId: 'agent-foreign',
    });

    await expect(
      updateCodeReviewAttemptForCallback({
        codeReviewId: reviewId,
        attemptId: foreignAttempt.id,
        status: 'failed',
        errorMessage: 'must not touch the foreign row',
      })
    ).rejects.toThrow('not found');

    const stored = await getCodeReviewAttemptForReview(otherReviewId, foreignAttempt.id);
    expect(stored?.status).toBe('running');
    expect(stored?.error_message).toBeNull();
  });

  it('returns a terminal explicit attempt unchanged', async () => {
    const reviewId = await insertReview();
    const terminalAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'failed',
      sessionId: 'agent-terminal-verified',
      errorMessage: 'startup failed',
      terminalReason: 'sandbox_error',
    });

    const returned = await updateCodeReviewAttemptForCallback({
      codeReviewId: reviewId,
      attemptId: terminalAttempt.id,
      status: 'cancelled',
      errorMessage: 'late callback',
      terminalReason: 'superseded',
    });

    expect(returned.id).toBe(terminalAttempt.id);
    expect(returned.status).toBe('failed');
    expect(returned.error_message).toBe('startup failed');
    expect(returned.terminal_reason).toBe('sandbox_error');

    const stored = await getCodeReviewAttemptForReview(reviewId, terminalAttempt.id);
    expect(stored?.status).toBe('failed');
    expect(stored?.error_message).toBe('startup failed');
    expect(stored?.terminal_reason).toBe('sandbox_error');
    expect(stored?.completed_at).toBe(terminalAttempt.completed_at);
  });
});

describe('getCodeReviewCallbackContext', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  async function insertReview(heavyFields = false) {
    const [review] = await db
      .insert(cloud_agent_code_reviews)
      .values({
        owned_by_user_id: testUser.id,
        repo_full_name: REPO,
        pr_number: 1,
        pr_url: `https://github.com/${REPO}/pull/1`,
        pr_title: 'Test PR',
        pr_author: 'octocat',
        base_ref: 'main',
        head_ref: 'feature/test',
        head_sha: `sha-${crypto.randomUUID()}`,
        status: 'running',
      })
      .returning({ id: cloud_agent_code_reviews.id });
    reviewIds.push(review.id);
    if (heavyFields) {
      await db
        .update(cloud_agent_code_reviews)
        .set({
          council_result: {
            decision: 'pass',
            aggregationStrategy: 'unanimous',
            specialists: [],
          } as CodeReviewCouncilResult,
          repository_review_instructions_imports: [
            { source: 'REVIEW.md', sha: null, status: 'imported' },
          ],
        })
        .where(eq(cloud_agent_code_reviews.id, review.id));
    }
    return review.id;
  }

  it('reads the context in one query and omits heavy review JSONB columns', async () => {
    const reviewId = await insertReview(true);
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });

    const selectSpy = jest.spyOn(db, 'select');
    try {
      const context = await getCodeReviewCallbackContext(reviewId, attempt.id);

      expect(context).not.toBeNull();
      expect(selectSpy).toHaveBeenCalledTimes(1);
      expect(context?.review.id).toBe(reviewId);
      expect(context?.review.council_result).toBeNull();
      expect(context?.review.repository_review_instructions_imports).toBeNull();
      expect(context?.proofAttempt.id).toBe(attempt.id);
      expect(context?.latestAttempt).toBe(context?.proofAttempt);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('returns null for a missing or foreign proof attempt', async () => {
    const reviewId = await insertReview();
    const otherReviewId = await insertReview();
    const foreignAttempt = await createCodeReviewAttempt({
      codeReviewId: otherReviewId,
      status: 'running',
    });

    await expect(
      getCodeReviewCallbackContext(reviewId, '00000000-0000-4000-8000-000000000999')
    ).resolves.toBeNull();
    await expect(getCodeReviewCallbackContext(reviewId, foreignAttempt.id)).resolves.toBeNull();
  });

  it('selects the highest newer attempt while keeping the proof attempt', async () => {
    const reviewId = await insertReview();
    const firstAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });
    await createCodeReviewAttempt({ codeReviewId: reviewId, status: 'running' });
    const latestAttempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
    });

    const context = await getCodeReviewCallbackContext(reviewId, firstAttempt.id);

    expect(context?.proofAttempt.id).toBe(firstAttempt.id);
    expect(context?.latestAttempt.id).toBe(latestAttempt.id);
    expect(context?.latestAttempt.attempt_number).toBe(3);
  });
});

describe('review list paging', () => {
  let testUser: User;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    testUser = await insertTestUser();
  });

  afterEach(async () => {
    if (reviewIds.length === 0) return;
    await db
      .delete(cloud_agent_code_reviews)
      .where(inArray(cloud_agent_code_reviews.id, reviewIds));
    reviewIds.length = 0;
  });

  afterAll(async () => {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, testUser.id));
  });

  it('gives every row one position when reviews share a creation time', async () => {
    const createdAt = '2026-03-04T05:06:07.000Z';
    const inserted: string[] = [];
    for (const prNumber of [1, 2, 3, 4]) {
      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values({
          owned_by_user_id: testUser.id,
          repo_full_name: REPO,
          pr_number: prNumber,
          pr_url: `https://github.com/${REPO}/pull/${prNumber}`,
          pr_title: 'Test PR',
          pr_author: 'octocat',
          base_ref: 'main',
          head_ref: 'feature/test',
          head_sha: `sha-${crypto.randomUUID()}`,
          created_at: createdAt,
        })
        .returning({ id: cloud_agent_code_reviews.id });
      reviewIds.push(review.id);
      inserted.push(review.id);
    }

    // Equal creation times leave the review id as the only ordering, so the
    // expected sequence is the ids in ascending order — the order PostgreSQL
    // uses for the uuid type.
    const expectedOrder = [...inserted].sort();

    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    const firstPage = await listCodeReviews({ owner, limit: 2, offset: 0 });
    const secondPage = await listCodeReviews({ owner, limit: 2, offset: 2 });

    expect(firstPage.map(row => row.id)).toEqual(expectedOrder.slice(0, 2));
    expect(secondPage.map(row => row.id)).toEqual(expectedOrder.slice(2));
  });

  it('keyset-pages equal timestamps with the raw microsecond cursor and id tie-breaker', async () => {
    const createdAt = '2099-01-01T00:00:00.123456Z';
    const inserted: string[] = [];
    for (const prNumber of [11, 12, 13, 14]) {
      const [review] = await db
        .insert(cloud_agent_code_reviews)
        .values({
          owned_by_user_id: testUser.id,
          repo_full_name: REPO,
          pr_number: prNumber,
          pr_url: `https://github.com/${REPO}/pull/${prNumber}`,
          pr_title: 'Test PR',
          pr_author: 'octocat',
          base_ref: 'main',
          head_ref: 'feature/test',
          head_sha: `sha-${crypto.randomUUID()}`,
          created_at: createdAt,
        })
        .returning({ id: cloud_agent_code_reviews.id });
      reviewIds.push(review.id);
      inserted.push(review.id);
    }

    const expectedOrder = [...inserted].sort();
    const owner = { type: 'user' as const, id: testUser.id, userId: testUser.id };
    const firstPage = await listCodeReviews({ owner, limit: 2, offset: 0 });
    expect(firstPage.map(row => row.id)).toEqual(expectedOrder.slice(0, 2));
    expect(firstPage[1]?.created_at).toContain('.123456');

    const cursor = {
      createdAt: firstPage[1]!.created_at,
      id: firstPage[1]!.id,
    };
    const { result: secondPage, queryCount } = await measureQueryCount(() =>
      listCodeReviews({ owner, limit: 2, offset: 0, cursor })
    );
    expect(queryCount).toBe(1);
    expect(secondPage.map(row => row.id)).toEqual(expectedOrder.slice(2));
  });
});
