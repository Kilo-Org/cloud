import { createHash } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_review_attempts,
  cloud_agent_code_reviews,
  code_review_analytics_findings,
  code_review_analytics_results,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';

import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  createCodeReview,
  createCodeReviewAttempt,
  updateCodeReviewStatus,
} from '../db/code-reviews';
import { finalizeCompletedCodeReviewWithAnalytics } from './db';
import type { CodeReviewAnalyticsManifest } from './contracts';

const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');

const capturedManifest: CodeReviewAnalyticsManifest = {
  schemaVersion: 1,
  taxonomyVersion: 1,
  change: {
    type: 'bug_fix',
    impact: 'high',
    complexity: 'medium',
    confidence: 'high',
  },
  findings: [
    { severity: 'critical', category: 'security', securityClass: 'auth_access' },
    { severity: 'warning', category: 'correctness', securityClass: null },
  ],
};

describe('Code Reviewer analytics completion persistence', () => {
  let userId: string;
  let organizationId: string;
  let organizationIntegrationId: string;
  let userIntegrationId: string;
  const reviewIds: string[] = [];

  beforeAll(async () => {
    userId = (await insertTestUser()).id;
    organizationId = (
      await createTestOrganization(
        `Review Analytics Persistence ${crypto.randomUUID()}`,
        userId,
        0,
        {},
        false
      )
    ).id;
    const [organizationIntegration, userIntegration] = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_organization_id: organizationId,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `analytics-persistence-org-${crypto.randomUUID()}`,
          platform_account_id: 'analytics-persistence-org',
          platform_account_login: 'analytics-persistence-org',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: userId,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `analytics-persistence-user-${crypto.randomUUID()}`,
          platform_account_id: 'analytics-persistence-user',
          platform_account_login: 'analytics-persistence-user',
          repository_access: 'all',
          integration_status: 'active',
        },
      ])
      .returning({ id: platform_integrations.id });
    if (!organizationIntegration || !userIntegration) {
      throw new Error('Expected analytics persistence integrations');
    }
    organizationIntegrationId = organizationIntegration.id;
    userIntegrationId = userIntegration.id;
  });

  afterAll(async () => {
    for (const reviewId of reviewIds) {
      await db.delete(cloud_agent_code_reviews).where(eq(cloud_agent_code_reviews.id, reviewId));
    }
    await db.delete(organizations).where(eq(organizations.id, organizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  });

  async function createRunningReview(analyticsEnabledAtDispatch: boolean) {
    const suffix = crypto.randomUUID();
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `analytics/repo-${suffix}`,
      prNumber: 1,
      prUrl: `https://github.com/analytics/repo-${suffix}/pull/1`,
      prTitle: 'Analytics test',
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: 'feature',
      headSha: sha(suffix),
      platform: 'github',
    });
    reviewIds.push(reviewId);
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      sessionId: `session-${suffix}`,
      analyticsEnabledAtDispatch,
    });
    await updateCodeReviewStatus(reviewId, 'running', {
      sessionId: attempt.session_id ?? undefined,
    });
    return { reviewId, attempt };
  }

  it('atomically completes an enrolled review and stores taxonomy-only findings', async () => {
    const { reviewId, attempt } = await createRunningReview(true);

    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        sourceAttemptId: attempt.id,
        sessionId: attempt.session_id ?? undefined,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toMatchObject({ outcome: 'applied', committedUsage: expect.any(Object) });

    const [review] = await db
      .select()
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));
    const [result] = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    const findings = await db
      .select()
      .from(code_review_analytics_findings)
      .where(eq(code_review_analytics_findings.analytics_result_id, result.id));

    expect(review.status).toBe('completed');
    expect(result).toEqual(
      expect.objectContaining({
        source_attempt_id: attempt.id,
        capture_status: 'captured',
        change_type: 'bug_fix',
        impact_level: 'high',
        complexity_level: 'medium',
        classification_confidence: 'high',
      })
    );
    expect(findings).toEqual([
      expect.objectContaining({
        ordinal: 0,
        severity: 'critical',
        category: 'security',
        security_class: 'auth_access',
      }),
      expect.objectContaining({
        ordinal: 1,
        severity: 'warning',
        category: 'correctness',
        security_class: null,
      }),
    ]);
  });

  it('returns the committed usage fields from the completion update', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    const completedAt = new Date('2026-03-04T05:06:07.000Z');

    const result = await finalizeCompletedCodeReviewWithAnalytics({
      codeReviewId: reviewId,
      sourceAttemptId: attempt.id,
      sessionId: attempt.session_id ?? undefined,
      cliSessionId: 'ses_committed_usage',
      completedAt,
      capture: { status: 'captured', manifest: capturedManifest },
    });

    const [committed] = await db
      .select({
        cli_session_id: cloud_agent_code_reviews.cli_session_id,
        completed_at: cloud_agent_code_reviews.completed_at,
        model: cloud_agent_code_reviews.model,
        total_tokens_in: cloud_agent_code_reviews.total_tokens_in,
        total_tokens_out: cloud_agent_code_reviews.total_tokens_out,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId));

    expect(result.outcome).toBe('applied');
    expect(result.committedUsage).toEqual(committed);
    expect(result.committedUsage?.cli_session_id).toBe('ses_committed_usage');
  });

  it('repairs non-captured coverage once and never downgrades captured data', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    const baseInput = {
      codeReviewId: reviewId,
      sourceAttemptId: attempt.id,
      sessionId: attempt.session_id ?? undefined,
      completedAt: new Date(),
    };

    await expect(
      finalizeCompletedCodeReviewWithAnalytics({ ...baseInput, capture: { status: 'missing' } })
    ).resolves.toMatchObject({ outcome: 'applied', committedUsage: expect.any(Object) });
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        ...baseInput,
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'repaired' });
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({ ...baseInput, capture: { status: 'invalid' } })
    ).resolves.toEqual({ outcome: 'duplicate' });

    const [result] = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    expect(result.capture_status).toBe('captured');
  });

  it.each(['missing', 'invalid', 'omitted'] as const)(
    'stores %s as coverage rather than a zero-finding capture',
    async captureStatus => {
      const { reviewId, attempt } = await createRunningReview(true);
      await finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        sourceAttemptId: attempt.id,
        completedAt: new Date(),
        capture: { status: captureStatus },
      });

      const [result] = await db
        .select()
        .from(code_review_analytics_results)
        .where(eq(code_review_analytics_results.code_review_id, reviewId));
      const findings = await db
        .select()
        .from(code_review_analytics_findings)
        .where(eq(code_review_analytics_findings.analytics_result_id, result.id));

      expect(result).toEqual(
        expect.objectContaining({
          capture_status: captureStatus,
          change_type: null,
          impact_level: null,
        })
      );
      expect(findings).toEqual([]);
    }
  );

  it('does not write analytics for disabled or stale attempts', async () => {
    const disabled = await createRunningReview(false);
    const stale = await createRunningReview(true);
    const newerAttempt = await createCodeReviewAttempt({
      codeReviewId: stale.reviewId,
      status: 'running',
      analyticsEnabledAtDispatch: true,
    });

    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: disabled.reviewId,
        sourceAttemptId: disabled.attempt.id,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'stale' });
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: stale.reviewId,
        sourceAttemptId: stale.attempt.id,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'stale' });

    const disabledResults = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, disabled.reviewId));
    const staleResults = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, stale.reviewId));
    expect(disabledResults).toEqual([]);
    expect(staleResults).toEqual([]);
    expect(newerAttempt.attempt_number).toBe(2);
  });

  it('locks the review first and loads the latest attempt and result in one joined SELECT', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    const originalTransaction = db.transaction.bind(db);
    let selectCalls = 0;
    const transactionSpy = jest.spyOn(db, 'transaction').mockImplementation(async callback => {
      return originalTransaction(async tx => {
        const selectSpy = jest.spyOn(tx, 'select');
        try {
          return await callback(tx);
        } finally {
          selectCalls = selectSpy.mock.calls.length;
          selectSpy.mockRestore();
        }
      });
    });

    try {
      await expect(
        finalizeCompletedCodeReviewWithAnalytics({
          codeReviewId: reviewId,
          sourceAttemptId: attempt.id,
          sessionId: attempt.session_id ?? undefined,
          completedAt: new Date(),
          capture: { status: 'captured', manifest: capturedManifest },
        })
      ).resolves.toMatchObject({ outcome: 'applied', committedUsage: expect.any(Object) });
      expect(selectCalls).toBe(2);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it('sees a newer attempt committed while waiting on the review lock', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    let finalization: ReturnType<typeof finalizeCompletedCodeReviewWithAnalytics> | undefined;

    await db.transaction(async tx => {
      await tx
        .select({ id: cloud_agent_code_reviews.id })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, reviewId))
        .for('update');
      const {
        rows: [{ pid }],
      } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);

      finalization = finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        sourceAttemptId: attempt.id,
        sessionId: attempt.session_id ?? undefined,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      });

      let blocked = false;
      for (let poll = 0; poll < 2_000 && !blocked; poll++) {
        const { rows } = await db.execute(sql`
          SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))
        `);
        blocked = rows.length > 0;
      }
      expect(blocked).toBe(true);

      await tx.insert(cloud_agent_code_review_attempts).values({
        code_review_id: reviewId,
        attempt_number: 2,
        status: 'running',
        analytics_enabled_at_dispatch: true,
      });
    });

    if (!finalization) {
      throw new Error('Expected finalization to start');
    }
    await expect(finalization).resolves.toEqual({ outcome: 'stale' });
    const results = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    expect(results).toEqual([]);
  });

  it('keeps attempt completion fields committed while waiting on the review lock', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    const firstCompletedAt = new Date('2025-01-01T00:00:00.000Z');
    const secondCompletedAt = new Date('2025-02-01T00:00:00.000Z');
    let first: ReturnType<typeof finalizeCompletedCodeReviewWithAnalytics> | undefined;
    let second: ReturnType<typeof finalizeCompletedCodeReviewWithAnalytics> | undefined;

    await db.transaction(async tx => {
      await tx
        .select({ id: cloud_agent_code_reviews.id })
        .from(cloud_agent_code_reviews)
        .where(eq(cloud_agent_code_reviews.id, reviewId))
        .for('update');
      const {
        rows: [{ pid }],
      } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);

      const baseInput = {
        codeReviewId: reviewId,
        sourceAttemptId: attempt.id,
        sessionId: attempt.session_id ?? undefined,
        capture: { status: 'captured' as const, manifest: capturedManifest },
      };
      first = finalizeCompletedCodeReviewWithAnalytics({
        ...baseInput,
        completedAt: firstCompletedAt,
      });
      second = finalizeCompletedCodeReviewWithAnalytics({
        ...baseInput,
        completedAt: secondCompletedAt,
      });

      let blockedCount = 0;
      for (let poll = 0; poll < 2_000 && blockedCount < 2; poll++) {
        const { rows } = await db.execute<{ count: number }>(sql`
          WITH RECURSIVE blocked(pid) AS (
            SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))
            UNION
            SELECT activity.pid FROM pg_stat_activity activity
            JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
          )
          SELECT count(*)::int AS count FROM blocked
        `);
        blockedCount = rows[0]?.count ?? 0;
      }
      expect(blockedCount).toBeGreaterThanOrEqual(2);
    });

    if (!first || !second) {
      throw new Error('Expected finalizations to start');
    }
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.map(outcome => outcome.outcome).sort()).toEqual(['applied', 'duplicate']);

    const [result] = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    const [completedAttempt] = await db
      .select()
      .from(cloud_agent_code_review_attempts)
      .where(eq(cloud_agent_code_review_attempts.id, attempt.id));
    expect(result.finalized_at).toBe(completedAttempt.completed_at);
  });

  it('serializes concurrent finalizations without duplicate analytics results', async () => {
    const { reviewId, attempt } = await createRunningReview(true);
    const input = {
      codeReviewId: reviewId,
      sourceAttemptId: attempt.id,
      sessionId: attempt.session_id ?? undefined,
      completedAt: new Date(),
      capture: { status: 'captured' as const, manifest: capturedManifest },
    };

    const outcomes = await Promise.all([
      finalizeCompletedCodeReviewWithAnalytics(input),
      finalizeCompletedCodeReviewWithAnalytics(input),
    ]);

    expect(outcomes.map(outcome => outcome.outcome).sort()).toEqual(['applied', 'duplicate']);
    const results = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    expect(results).toHaveLength(1);
  });

  it('returns stale for a missing review or a review with no attempts', async () => {
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: crypto.randomUUID(),
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'stale' });

    const suffix = crypto.randomUUID();
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: `analytics/no-attempt-${suffix}`,
      prNumber: 1,
      prUrl: `https://github.com/analytics/no-attempt-${suffix}/pull/1`,
      prTitle: 'No attempt test',
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: 'feature',
      headSha: sha(suffix),
      platform: 'github',
    });
    reviewIds.push(reviewId);
    await updateCodeReviewStatus(reviewId, 'running');

    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'stale' });

    const results = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    expect(results).toEqual([]);
  });

  it('returns terminal for failed reviews and failed latest attempts', async () => {
    const failedReview = await createRunningReview(true);
    await updateCodeReviewStatus(failedReview.reviewId, 'failed');
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: failedReview.reviewId,
        sourceAttemptId: failedReview.attempt.id,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({
      outcome: 'terminal',
      currentStatus: 'failed',
      terminalReason: null,
    });

    const failedAttempt = await createRunningReview(true);
    await db
      .update(cloud_agent_code_review_attempts)
      .set({ status: 'failed' })
      .where(eq(cloud_agent_code_review_attempts.id, failedAttempt.attempt.id));
    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: failedAttempt.reviewId,
        sourceAttemptId: failedAttempt.attempt.id,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({
      outcome: 'terminal',
      currentStatus: 'running',
      terminalReason: null,
    });
  });

  it('rejects analytics persistence for personal reviews', async () => {
    const suffix = crypto.randomUUID();
    const reviewId = await createCodeReview({
      owner: { type: 'user', id: userId, userId },
      platformIntegrationId: userIntegrationId,
      repoFullName: `analytics/personal-${suffix}`,
      prNumber: 1,
      prUrl: `https://github.com/analytics/personal-${suffix}/pull/1`,
      prTitle: 'Personal analytics test',
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: 'feature',
      headSha: sha(suffix),
      platform: 'github',
    });
    reviewIds.push(reviewId);
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      analyticsEnabledAtDispatch: true,
    });
    await updateCodeReviewStatus(reviewId, 'running');

    await expect(
      finalizeCompletedCodeReviewWithAnalytics({
        codeReviewId: reviewId,
        sourceAttemptId: attempt.id,
        completedAt: new Date(),
        capture: { status: 'captured', manifest: capturedManifest },
      })
    ).resolves.toEqual({ outcome: 'stale' });

    const results = await db
      .select()
      .from(code_review_analytics_results)
      .where(eq(code_review_analytics_results.code_review_id, reviewId));
    expect(results).toEqual([]);
  });
});
