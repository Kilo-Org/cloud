import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  cloud_agent_code_review_attempts,
  kilocode_users,
  organizations,
  platform_integrations,
} from '@kilocode/db/schema';
import {
  CodeReviewAnalyticsClassificationConfidence,
  CodeReviewAnalyticsImpactLevel,
} from '@kilocode/db/schema-types';
import { eq, sql } from 'drizzle-orm';

import {
  buildCodeReviewAnalyticsImpactScoringSql,
  finalizeCompletedCodeReviewWithAnalytics,
  getCodeReviewAnalyticsDashboard,
} from '@/lib/code-reviews/analytics/db';
import { setReviewAnalyticsEnabled } from '@/lib/code-reviews/analytics/settings';
import {
  createCodeReview,
  createCodeReviewAttempt,
  updateCodeReviewStatus,
} from '@/lib/code-reviews/db/code-reviews';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { codeReviewAnalyticsRouter } from './code-review-analytics-router';
import * as analyticsContracts from '@/lib/code-reviews/analytics/contracts';
import type { CodeReviewAnalyticsManifest } from '@/lib/code-reviews/analytics/contracts';

const testRouter = createTRPCRouter({
  codeReviews: createTRPCRouter({ analytics: codeReviewAnalyticsRouter }),
});

const randomSha = () => `${crypto.randomUUID().replaceAll('-', '')}00000000`;

function manifest(input: {
  type: CodeReviewAnalyticsManifest['change']['type'];
  impact: CodeReviewAnalyticsManifest['change']['impact'];
  confidence?: CodeReviewAnalyticsManifest['change']['confidence'];
  findings?: CodeReviewAnalyticsManifest['findings'];
}): CodeReviewAnalyticsManifest {
  return {
    schemaVersion: 1,
    taxonomyVersion: 1,
    change: {
      type: input.type,
      impact: input.impact,
      complexity: 'medium',
      confidence: input.confidence ?? 'high',
    },
    findings: input.findings ?? [],
  };
}

describe('Code Reviewer analytics router', () => {
  let ownerId: string;
  let memberId: string;
  let outsiderId: string;
  let organizationId: string;
  let organizationIntegrationId: string;
  let outsiderIntegrationId: string;

  beforeAll(async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization(
      `Analytics Router ${crypto.randomUUID()}`,
      owner.id,
      0,
      {},
      false
    );
    ownerId = owner.id;
    memberId = member.id;
    outsiderId = outsider.id;
    organizationId = organization.id;
    const [organizationIntegration, outsiderIntegration] = await db
      .insert(platform_integrations)
      .values([
        {
          owned_by_organization_id: organizationId,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `analytics-org-${crypto.randomUUID()}`,
          platform_account_id: 'analytics-org',
          platform_account_login: 'analytics-org',
          repository_access: 'all',
          integration_status: 'active',
        },
        {
          owned_by_user_id: outsiderId,
          platform: 'github',
          integration_type: 'app',
          platform_installation_id: `analytics-user-${crypto.randomUUID()}`,
          platform_account_id: 'analytics-user',
          platform_account_login: 'analytics-user',
          repository_access: 'all',
          integration_status: 'active',
        },
      ])
      .returning({ id: platform_integrations.id });
    if (!organizationIntegration || !outsiderIntegration) {
      throw new Error('Expected analytics review integrations');
    }
    organizationIntegrationId = organizationIntegration.id;
    outsiderIntegrationId = outsiderIntegration.id;
    await addUserToOrganization(organizationId, memberId, 'member');
    await setReviewAnalyticsEnabled({
      owner: { type: 'org', id: organizationId },
      platform: 'github',
      enabled: true,
      createdBy: ownerId,
    });
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organizationId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, ownerId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, memberId));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, outsiderId));
  });

  async function captureReview(input: {
    repository: string;
    prNumber: number;
    headSha: string;
    model?: string;
    analyticsManifest: CodeReviewAnalyticsManifest;
    owner?:
      | { type: 'org'; id: string; userId: string }
      | { type: 'user'; id: string; userId: string };
  }) {
    const owner = input.owner ?? { type: 'org' as const, id: organizationId, userId: ownerId };
    const reviewId = await createCodeReview({
      owner,
      platformIntegrationId:
        owner.type === 'org' ? organizationIntegrationId : outsiderIntegrationId,
      repoFullName: input.repository,
      prNumber: input.prNumber,
      prUrl: `https://github.com/${input.repository}/pull/${input.prNumber}`,
      prTitle: `PR ${input.prNumber}`,
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: `feature-${input.prNumber}`,
      headSha: input.headSha,
      platform: 'github',
    });
    const attempt = await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'running',
      analyticsEnabledAtDispatch: true,
    });
    await updateCodeReviewStatus(
      reviewId,
      'running',
      input.model === undefined ? {} : { model: input.model }
    );
    await finalizeCompletedCodeReviewWithAnalytics({
      codeReviewId: reviewId,
      sourceAttemptId: attempt.id,
      completedAt: new Date(),
      capture: { status: 'captured', manifest: input.analyticsManifest },
    });
    return reviewId;
  }

  async function createReviewWithAttempts(input: {
    repository: string;
    attempts: Array<{
      status: 'completed' | 'failed' | 'running' | 'pending';
      analyticsEnabledAtDispatch?: boolean | null;
      completedAt?: Date | null;
    }>;
    reviewStatus?: 'completed' | 'running';
  }) {
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId: ownerId },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: input.repository,
      prNumber: 1,
      prUrl: `https://github.com/${input.repository}/pull/1`,
      prTitle: 'Attempt ordering test',
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: `feature-${crypto.randomUUID()}`,
      headSha: randomSha(),
      platform: 'github',
    });
    await db.insert(cloud_agent_code_review_attempts).values(
      input.attempts.map((attempt, index) => ({
        code_review_id: reviewId,
        attempt_number: index + 1,
        status: attempt.status,
        analytics_enabled_at_dispatch:
          attempt.analyticsEnabledAtDispatch === undefined
            ? true
            : attempt.analyticsEnabledAtDispatch,
        completed_at: attempt.completedAt?.toISOString() ?? null,
      }))
    );
    await updateCodeReviewStatus(reviewId, input.reviewStatus ?? 'completed', {
      completedAt: new Date(),
    });
    return reviewId;
  }

  async function completeEnrolledReviewWithoutAnalyticsResult(repository: string) {
    const completedAt = new Date();
    const reviewId = await createCodeReview({
      owner: { type: 'org', id: organizationId, userId: ownerId },
      platformIntegrationId: organizationIntegrationId,
      repoFullName: repository,
      prNumber: 1,
      prUrl: `https://github.com/${repository}/pull/1`,
      prTitle: 'Missing analytics result',
      prAuthor: 'octocat',
      prAuthorGithubId: '1234',
      baseRef: 'main',
      headRef: 'feature-missing-result',
      headSha: randomSha(),
      platform: 'github',
    });
    await createCodeReviewAttempt({
      codeReviewId: reviewId,
      status: 'completed',
      completedAt,
      analyticsEnabledAtDispatch: true,
    });
    await updateCodeReviewStatus(reviewId, 'completed', { completedAt });
  }

  it('returns owner-scoped, deduplicated metrics and GitHub contributors to members', async () => {
    const repository = `analytics/router-${crypto.randomUUID()}`;
    const claudeModel = 'anthropic/claude-sonnet-4.6';
    const gptModel = 'openai/gpt-5.1';
    await captureReview({
      repository,
      prNumber: 1,
      headSha: randomSha(),
      model: claudeModel,
      analyticsManifest: manifest({
        type: 'feature',
        impact: 'high',
        findings: [
          { severity: 'critical', category: 'security', securityClass: 'auth_access' },
          { severity: 'warning', category: 'correctness', securityClass: null },
        ],
      }),
    });
    await captureReview({
      repository,
      prNumber: 1,
      headSha: randomSha(),
      model: claudeModel,
      analyticsManifest: manifest({
        type: 'bug_fix',
        impact: 'medium',
        findings: [{ severity: 'suggestion', category: 'test_quality', securityClass: null }],
      }),
    });
    await captureReview({
      repository,
      prNumber: 2,
      headSha: randomSha(),
      model: gptModel,
      analyticsManifest: manifest({
        type: 'feature',
        impact: 'high',
        findings: [{ severity: 'suggestion', category: 'performance', securityClass: null }],
      }),
    });
    await captureReview({
      repository,
      prNumber: 3,
      headSha: randomSha(),
      model: gptModel,
      analyticsManifest: manifest({ type: 'bug_fix', impact: 'low' }),
    });
    await captureReview({
      repository,
      prNumber: 4,
      headSha: randomSha(),
      model: gptModel,
      analyticsManifest: manifest({ type: 'maintenance', impact: 'high', confidence: 'low' }),
    });
    await captureReview({
      repository,
      prNumber: 5,
      headSha: randomSha(),
      model: gptModel,
      analyticsManifest: manifest({
        type: 'bug_fix',
        impact: 'high',
        findings: [{ severity: 'warning', category: 'reliability', securityClass: null }],
      }),
    });

    const personalRepository = `analytics/personal-${crypto.randomUUID()}`;
    await captureReview({
      repository: personalRepository,
      prNumber: 99,
      headSha: randomSha(),
      analyticsManifest: manifest({ type: 'feature', impact: 'high' }),
      owner: { type: 'user', id: outsiderId, userId: outsiderId },
    });

    const memberCaller = await createCallerForRouter(testRouter, memberId);
    const dashboard = await memberCaller.codeReviews.analytics.getDashboard({
      organizationId,
      platform: 'github',
      periodDays: 7,
    });

    expect(dashboard.settings).toEqual({ enabled: true, canManage: false, platform: 'github' });
    expect(dashboard.coverage).toEqual(
      expect.objectContaining({ enrolledCompletedReviews: 6, captured: 6, capturePercentage: 100 })
    );
    expect(dashboard.summary).toEqual({
      trackedReviews: 6,
      trackedPrsOrMrs: 5,
      totalFindings: 5,
      criticalFindings: 1,
      warningFindings: 2,
      highImpactChanges: 2,
      estimatedImpactPoints: 9,
    });
    expect(dashboard.repositoryOptions).toEqual([repository]);
    expect(dashboard.impactBreakdown.impact).toEqual({
      low: 1,
      medium: 1,
      high: 2,
      unclassified: 1,
    });
    expect(dashboard.impactBreakdown.complexity).toEqual([
      { value: 'medium', count: 5, lowConfidenceCount: 1 },
    ]);
    expect(dashboard.impactBreakdown.changeTypes).toEqual(
      expect.arrayContaining([
        { value: 'bug_fix', count: 3, lowConfidenceCount: 0 },
        { value: 'feature', count: 1, lowConfidenceCount: 0 },
        { value: 'maintenance', count: 1, lowConfidenceCount: 1 },
      ])
    );
    expect(dashboard.modelBreakdown).toEqual([
      {
        model: claudeModel,
        trackedReviews: 2,
        totalFindings: 3,
        criticalFindings: 1,
        warningFindings: 1,
        suggestionFindings: 1,
      },
      {
        model: gptModel,
        trackedReviews: 4,
        totalFindings: 2,
        criticalFindings: 0,
        warningFindings: 1,
        suggestionFindings: 1,
      },
    ]);
    expect(dashboard.repositories).toEqual([
      expect.objectContaining({
        repository,
        trackedPrsOrMrs: 5,
        estimatedImpactPoints: 9,
        highImpactChanges: 2,
        criticalFindings: 1,
        warningFindings: 2,
        suggestionFindings: 2,
      }),
    ]);
    expect(dashboard.contributors.capability).toBe('available');
    expect(dashboard.contributors.rows).toEqual([
      expect.objectContaining({
        contributorKey: 'github-id:1234',
        limitedData: false,
        trackedPrs: 5,
        estimatedImpactPoints: 9,
        highImpactPrs: 2,
        prsWithoutCriticalFindings: 4,
      }),
    ]);
  });

  it('derives dashboard impact scoring SQL from the shared analytics contract', async () => {
    const scoring = buildCodeReviewAnalyticsImpactScoringSql();
    const impactLevels = Object.values(CodeReviewAnalyticsImpactLevel);
    const confidenceLevels = Object.values(CodeReviewAnalyticsClassificationConfidence);
    const combinations = impactLevels.flatMap(impact =>
      confidenceLevels.map(confidence => ({ impact, confidence }))
    );
    const valuesSql = sql.join(
      combinations.map(({ impact, confidence }) => sql`(${impact}::text, ${confidence}::text)`),
      sql`, `
    );
    const result = await db.execute<{
      impact_level: string;
      classification_confidence: string;
      impact_points: number;
      is_high_impact: boolean;
      is_low_eligible: boolean;
      is_medium_eligible: boolean;
      is_low_confidence: boolean;
    }>(sql`
      SELECT
        impact_level,
        classification_confidence,
        ${scoring.impactPointsSql} AS impact_points,
        ${scoring.isHighImpactSql} AS is_high_impact,
        ${scoring.impactEligibilitySql(CodeReviewAnalyticsImpactLevel.Low)} AS is_low_eligible,
        ${scoring.impactEligibilitySql(CodeReviewAnalyticsImpactLevel.Medium)} AS is_medium_eligible,
        ${scoring.lowConfidenceSql} AS is_low_confidence
      FROM (VALUES ${valuesSql}) AS rows(impact_level, classification_confidence)
    `);

    expect(result.rows).toHaveLength(combinations.length);
    for (const row of result.rows) {
      const impact = row.impact_level as CodeReviewAnalyticsImpactLevel;
      const confidence =
        row.classification_confidence as CodeReviewAnalyticsClassificationConfidence;
      const expectedPoints = analyticsContracts.getCodeReviewAnalyticsImpactPoints(
        impact,
        confidence
      );
      expect(row.impact_points).toBe(expectedPoints);
      expect(row.is_high_impact).toBe(
        impact === CodeReviewAnalyticsImpactLevel.High && expectedPoints > 0
      );
      expect(row.is_low_eligible).toBe(
        impact === CodeReviewAnalyticsImpactLevel.Low && expectedPoints > 0
      );
      expect(row.is_medium_eligible).toBe(
        impact === CodeReviewAnalyticsImpactLevel.Medium && expectedPoints > 0
      );
      expect(row.is_low_confidence).toBe(
        impactLevels.every(
          level => analyticsContracts.getCodeReviewAnalyticsImpactPoints(level, confidence) === 0
        )
      );
    }
  });

  it('counts an enrolled completion without a result as missing coverage', async () => {
    const repository = `analytics/missing-${crypto.randomUUID()}`;
    await completeEnrolledReviewWithoutAnalyticsResult(repository);
    const memberCaller = await createCallerForRouter(testRouter, memberId);

    const dashboard = await memberCaller.codeReviews.analytics.getDashboard({
      organizationId,
      platform: 'github',
      periodDays: 7,
      repository,
    });

    expect(dashboard.coverage).toEqual({
      enrolledCompletedReviews: 1,
      captured: 0,
      missing: 1,
      invalid: 0,
      omitted: 0,
      capturePercentage: 0,
    });
    expect(dashboard.summary).toEqual({
      trackedReviews: 0,
      trackedPrsOrMrs: 0,
      totalFindings: 0,
      criticalFindings: 0,
      warningFindings: 0,
      highImpactChanges: 0,
      estimatedImpactPoints: 0,
    });
    expect(dashboard.repositoryOptions).toContain(repository);
    expect(dashboard.modelBreakdown).toEqual([]);
  });

  it('excludes superseded earlier completed enrolled attempts', async () => {
    const repository = `analytics/superseded-${crypto.randomUUID()}`;
    const inWindow = new Date(Date.now() - 60_000);
    const outsideWindow = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    await createReviewWithAttempts({
      repository,
      attempts: [
        { status: 'completed', completedAt: inWindow },
        { status: 'failed', completedAt: inWindow },
      ],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [
        { status: 'completed', completedAt: inWindow },
        { status: 'running', completedAt: null },
      ],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [
        { status: 'completed', completedAt: inWindow },
        { status: 'completed', analyticsEnabledAtDispatch: false, completedAt: inWindow },
      ],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [
        { status: 'completed', completedAt: inWindow },
        { status: 'completed', completedAt: outsideWindow },
      ],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [
        { status: 'completed', completedAt: inWindow },
        { status: 'completed', completedAt: inWindow },
      ],
    });

    const memberCaller = await createCallerForRouter(testRouter, memberId);
    const dashboard = await memberCaller.codeReviews.analytics.getDashboard({
      organizationId,
      platform: 'github',
      periodDays: 7,
      repository,
    });

    expect(dashboard.coverage).toEqual({
      enrolledCompletedReviews: 1,
      captured: 0,
      missing: 1,
      invalid: 0,
      omitted: 0,
      capturePercentage: 0,
    });
  });

  it('enrolls a review by its latest attempt while keeping repository options unscoped', async () => {
    const filteredRepository = `analytics/latest-${crypto.randomUUID()}`;
    const otherRepository = `analytics/other-${crypto.randomUUID()}`;
    const inWindow = new Date(Date.now() - 60_000);

    await createReviewWithAttempts({
      repository: filteredRepository,
      attempts: [
        { status: 'completed', analyticsEnabledAtDispatch: false, completedAt: inWindow },
        { status: 'completed', analyticsEnabledAtDispatch: true, completedAt: inWindow },
      ],
    });
    await createReviewWithAttempts({
      repository: filteredRepository,
      attempts: [{ status: 'completed', completedAt: inWindow }],
      reviewStatus: 'running',
    });
    await createReviewWithAttempts({
      repository: otherRepository,
      attempts: [{ status: 'completed', completedAt: inWindow }],
    });

    const memberCaller = await createCallerForRouter(testRouter, memberId);
    const dashboard = await memberCaller.codeReviews.analytics.getDashboard({
      organizationId,
      platform: 'github',
      periodDays: 7,
      repository: filteredRepository,
    });

    expect(dashboard.coverage).toEqual({
      enrolledCompletedReviews: 1,
      captured: 0,
      missing: 1,
      invalid: 0,
      omitted: 0,
      capturePercentage: 0,
    });
    expect(dashboard.repositoryOptions).toEqual(
      expect.arrayContaining([filteredRepository, otherRepository])
    );
  });

  it('applies inclusive start and exclusive end bounds to the latest attempt completion', async () => {
    const repository = `analytics/bounds-${crypto.randomUUID()}`;
    const startDate = new Date('2026-01-10T00:00:00.000Z');
    const endDate = new Date('2026-01-17T00:00:00.000Z');

    await createReviewWithAttempts({
      repository,
      attempts: [{ status: 'completed', completedAt: startDate }],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [{ status: 'completed', completedAt: endDate }],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [{ status: 'completed', completedAt: new Date(startDate.getTime() - 1) }],
    });
    await createReviewWithAttempts({
      repository,
      attempts: [{ status: 'completed', completedAt: new Date(endDate.getTime() - 1) }],
    });

    const dashboard = await getCodeReviewAnalyticsDashboard({
      db,
      owner: { type: 'org', id: organizationId },
      platform: 'github',
      startDate: startDate.toISOString(),
      endDate: endDate.toISOString(),
      repository,
      canManage: false,
    });

    expect(dashboard.coverage).toEqual({
      enrolledCompletedReviews: 2,
      captured: 0,
      missing: 2,
      invalid: 0,
      omitted: 0,
      capturePercentage: 0,
    });
  });

  it('requires organization scope for reads and settings changes', async () => {
    const caller = await createCallerForRouter(testRouter, ownerId);

    await expect(
      caller.codeReviews.analytics.getDashboard({
        platform: 'github',
        periodDays: 7,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.codeReviews.analytics.setEnabled({
        platform: 'github',
        enabled: true,
      } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('allows owner toggles while rejecting member mutation and non-member reads', async () => {
    const memberCaller = await createCallerForRouter(testRouter, memberId);
    const ownerCaller = await createCallerForRouter(testRouter, ownerId);
    const outsiderCaller = await createCallerForRouter(testRouter, outsiderId);

    await expect(
      memberCaller.codeReviews.analytics.setEnabled({
        organizationId,
        platform: 'github',
        enabled: false,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      ownerCaller.codeReviews.analytics.setEnabled({
        organizationId,
        platform: 'github',
        enabled: false,
      })
    ).resolves.toEqual({ enabled: false });
    await expect(
      outsiderCaller.codeReviews.analytics.getDashboard({
        organizationId,
        platform: 'github',
        periodDays: 7,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
