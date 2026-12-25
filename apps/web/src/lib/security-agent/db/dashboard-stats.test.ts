import { describe, expect, it, jest } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { security_findings } from '@kilocode/db/schema';
import type { NewSecurityFinding } from '@kilocode/db/schema';
import type { SecurityFindingAnalysis } from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getDashboardStats } from './dashboard-stats';

const slaConfig = {
  slaCriticalDays: 15,
  slaHighDays: 30,
  slaMediumDays: 45,
  slaLowDays: 90,
};

function finding(
  userId: string,
  sourceId: string,
  overrides: Partial<NewSecurityFinding>
): NewSecurityFinding {
  return {
    owned_by_user_id: userId,
    repo_full_name: 'Kilo-Org/cloud',
    source: 'dependabot',
    source_id: sourceId,
    severity: 'high',
    package_name: `package-${sourceId}`,
    package_ecosystem: 'npm',
    title: `Security Finding ${sourceId}`,
    ...overrides,
  };
}

function analysis({
  isExploitable,
  suggestedAction,
}: {
  isExploitable: boolean | 'unknown';
  suggestedAction: 'dismiss' | 'open_pr' | 'manual_review' | 'monitor';
}): SecurityFindingAnalysis {
  return {
    analyzedAt: '2026-06-17T00:00:00.000Z',
    sandboxAnalysis: {
      isExploitable,
      exploitabilityReasoning: 'Test reasoning',
      usageLocations: [],
      suggestedFix: 'Update dependency',
      suggestedAction,
      summary: 'Test analysis',
      rawMarkdown: 'Test analysis',
      analysisAt: '2026-06-17T00:00:00.000Z',
    },
  };
}

describe('getDashboardStats', () => {
  it('returns guided urgency, priority, and repository action data within owner scope', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const now = Date.now();
    const overdueAt = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const dueSoonAt = new Date(now + 3 * 24 * 60 * 60 * 1000).toISOString();

    await db.insert(security_findings).values([
      finding(user.id, 'dashboard-overdue', {
        severity: 'critical',
        title: 'Critical overdue finding',
        sla_due_at: overdueAt,
      }),
      finding(user.id, 'dashboard-due-soon', {
        sla_due_at: dueSoonAt,
        analysis_status: 'completed',
        analysis: analysis({ isExploitable: true, suggestedAction: 'open_pr' }),
      }),
      finding(user.id, 'dashboard-review', {
        repo_full_name: 'Kilo-Org/kilocode',
        sla_due_at: null,
        analysis_status: 'completed',
        analysis: analysis({ isExploitable: 'unknown', suggestedAction: 'manual_review' }),
      }),
      finding(otherUser.id, 'dashboard-other-owner', {
        severity: 'critical',
        sla_due_at: overdueAt,
      }),
    ]);

    const result = await getDashboardStats({
      owner: { userId: user.id },
      slaEnabled: true,
      slaConfig,
    });

    expect(result.sla.overall).toEqual({ total: 2, withinSla: 1, overdue: 1 });
    expect(result.sla.dueSoon).toEqual({ total: 1, exploitable: 1 });
    expect(result.sla.untrackedCount).toBe(1);
    expect(result.severity).toEqual({ critical: 1, high: 2, medium: 0, low: 0 });
    expect(result.analysis).toMatchObject({
      total: 3,
      analyzed: 2,
      exploitable: 1,
      needsReview: 1,
      notAnalyzed: 1,
    });
    expect(result.priorityFinding).toMatchObject({
      severity: 'critical',
      title: 'Critical overdue finding',
      repoFullName: 'Kilo-Org/cloud',
      analysisStatus: null,
      isExploitable: null,
      slaDueAt: overdueAt,
      daysOverdue: 2,
    });
    expect(result.priorityFinding?.slaDueAt).toMatch(/T/);
    expect(result.repositoryCount).toBe(2);
    expect(result.repoHealth).toEqual([
      {
        repoFullName: 'Kilo-Org/cloud',
        open: 2,
        critical: 1,
        high: 1,
        medium: 0,
        low: 0,
        overdue: 1,
        exploitable: 1,
        needsAction: 2,
        slaCompliancePercent: 50,
        slaComplianceMeasured: true,
      },
      {
        repoFullName: 'Kilo-Org/kilocode',
        open: 1,
        critical: 0,
        high: 1,
        medium: 0,
        low: 0,
        overdue: 0,
        exploitable: 0,
        needsAction: 1,
        // Preserve the numeric field for installed clients while exposing honest measurement state.
        slaCompliancePercent: 100,
        slaComplianceMeasured: false,
      },
    ]);
  });

  it('applies the exact repository filter and risk-first ordering when SLA is disabled', async () => {
    const user = await insertTestUser();
    const overdueAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();

    await db.insert(security_findings).values([
      finding(user.id, 'dashboard-filter-cloud', { repo_full_name: 'Kilo-Org/cloud' }),
      finding(user.id, 'dashboard-filter-web-complete', {
        repo_full_name: 'Kilo-Org/web',
        title: 'Completed analysis with expired deadline',
        sla_due_at: overdueAt,
        analysis_status: 'completed',
        analysis: analysis({ isExploitable: false, suggestedAction: 'monitor' }),
      }),
      finding(user.id, 'dashboard-filter-web-needs-analysis', {
        repo_full_name: 'Kilo-Org/web',
        title: 'Finding needing analysis',
      }),
    ]);

    const result = await getDashboardStats({
      owner: { userId: user.id },
      repoFullName: 'Kilo-Org/web',
      slaEnabled: false,
      slaConfig,
    });

    expect(result.analysis.total).toBe(2);
    expect(result.repositoryCount).toBe(1);
    expect(result.repoHealth).toHaveLength(1);
    expect(result.repoHealth[0]?.repoFullName).toBe('Kilo-Org/web');
    expect(result.priorityFinding).toMatchObject({
      repoFullName: 'Kilo-Org/web',
      title: 'Finding needing analysis',
      analysisStatus: null,
    });
  });

  it('extracts analysis JSONB fields once in the shared base CTE instead of re-reading them downstream', async () => {
    const user = await insertTestUser();
    await db.insert(security_findings).values([
      finding(user.id, 'dashboard-jsonb-complete', {
        analysis_status: 'completed',
        analysis: analysis({ isExploitable: true, suggestedAction: 'open_pr' }),
      }),
      finding(user.id, 'dashboard-jsonb-pending', {
        analysis_status: 'pending',
      }),
    ]);

    const executeSpy = jest.spyOn(readDb, 'execute');
    try {
      await getDashboardStats({
        owner: { userId: user.id },
        slaEnabled: true,
        slaConfig,
      });

      expect(executeSpy).toHaveBeenCalledTimes(1);
      const { sql: text } = new PgDialect().sqlToQuery(executeSpy.mock.calls[0]?.[0] as never);
      const baseStart = text.indexOf('WITH base AS (');
      const openAggStart = text.indexOf('open_agg AS (');
      expect(baseStart).toBeGreaterThanOrEqual(0);
      expect(openAggStart).toBeGreaterThan(baseStart);

      const baseSelect = text.slice(baseStart, openAggStart);
      expect(baseSelect).toContain("->'sandboxAnalysis'->>'isExploitable' AS is_exploitable");
      expect(baseSelect).toContain("->'triage'->>'suggestedAction' AS triage_suggested_action");
      expect(baseSelect).toMatch(
        /COALESCE\([\s\S]*->'sandboxAnalysis'->>'suggestedAction'[\s\S]*\)\s+AS effective_suggested_action/
      );
      expect(baseSelect).not.toMatch(/\bAS analysis\b/);

      const downstream = text.slice(openAggStart);
      expect(downstream).not.toMatch(/analysis\s*->/);
      expect(downstream).toContain('effective_suggested_action');
      expect(downstream).toContain('triage_suggested_action');
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('reads dashboard aggregates and lists in a single database round trip', async () => {
    const user = await insertTestUser();
    await db.insert(security_findings).values(finding(user.id, 'dashboard-single-query', {}));

    const executeSpy = jest.spyOn(readDb, 'execute');
    try {
      const result = await getDashboardStats({
        owner: { userId: user.id },
        slaEnabled: true,
        slaConfig,
      });

      expect(result.analysis.total).toBe(1);
      expect(executeSpy).toHaveBeenCalledTimes(1);
    } finally {
      executeSpy.mockRestore();
    }
  });

  it('returns the same aggregates for a repository filter as the owner-wide view restricted to that repository', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const now = Date.now();
    const overdueAt = new Date(now - 2 * 24 * 60 * 60 * 1000).toISOString();
    const fixedAt = new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString();
    const detectedAt = new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString();

    await db.insert(security_findings).values([
      finding(user.id, 'dashboard-scope-cloud-open', {
        severity: 'critical',
        sla_due_at: overdueAt,
      }),
      finding(user.id, 'dashboard-scope-cloud-second', {
        severity: 'low',
      }),
      finding(user.id, 'dashboard-scope-web-open', {
        repo_full_name: 'Kilo-Org/web',
        severity: 'high',
        sla_due_at: overdueAt,
      }),
      finding(user.id, 'dashboard-scope-cloud-fixed', {
        severity: 'medium',
        status: 'fixed',
        fixed_at: fixedAt,
        first_detected_at: detectedAt,
      }),
      finding(user.id, 'dashboard-scope-web-fixed', {
        repo_full_name: 'Kilo-Org/web',
        severity: 'medium',
        status: 'fixed',
        fixed_at: fixedAt,
        first_detected_at: detectedAt,
      }),
      finding(otherUser.id, 'dashboard-scope-other-owner', {
        severity: 'critical',
      }),
    ]);

    const ownerWide = await getDashboardStats({
      owner: { userId: user.id },
      slaEnabled: true,
      slaConfig,
    });
    const repoScoped = await getDashboardStats({
      owner: { userId: user.id },
      repoFullName: 'Kilo-Org/web',
      slaEnabled: true,
      slaConfig,
    });

    // The repo-scoped view equals the owner-wide view restricted to the repo.
    expect(repoScoped.repositoryCount).toBe(1);
    expect(repoScoped.repoHealth.map(r => r.repoFullName)).toEqual(['Kilo-Org/web']);
    expect(repoScoped.repoHealth[0]).toEqual(
      ownerWide.repoHealth.find(r => r.repoFullName === 'Kilo-Org/web')
    );
    expect(repoScoped.status).toEqual({ open: 1, fixed: 1, ignored: 0 });
    expect(ownerWide.status).toEqual({ open: 3, fixed: 2, ignored: 0 });
    expect(repoScoped.severity).toEqual({ critical: 0, high: 1, medium: 0, low: 0 });
    expect(repoScoped.sla.overall).toEqual({ total: 1, withinSla: 0, overdue: 1 });
    expect(repoScoped.priorityFinding?.repoFullName).toBe('Kilo-Org/web');
    expect(repoScoped.overdue.map(o => o.repoFullName)).toEqual(['Kilo-Org/web']);
    expect(repoScoped.mttr.bySeverity.medium).toMatchObject({ count: 1 });
    expect(repoScoped.analysis.total).toBe(1);
  });

  it('bounds MTTR to the recent fixed-at window and sample cap while keeping fixed status counts', async () => {
    const user = await insertTestUser();
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    const rows: NewSecurityFinding[] = [
      finding(user.id, 'mttr-outside-window', {
        severity: 'critical',
        status: 'fixed',
        fixed_at: new Date(now - 180 * day).toISOString(),
        first_detected_at: new Date(now - 200 * day).toISOString(),
      }),
    ];

    // The 1,001 recent high findings exceed the 1,000-row sample cap. The
    // oldest one would skew the average if it were included.
    for (let i = 0; i <= 1000; i++) {
      const fixedAt = now - (i + 1) * 60 * 1000;
      const daysToFix = i === 1000 ? 800 : 1;
      rows.push(
        finding(user.id, `mttr-sample-${i}`, {
          severity: 'high',
          status: 'fixed',
          fixed_at: new Date(fixedAt).toISOString(),
          first_detected_at: new Date(fixedAt - daysToFix * day).toISOString(),
        })
      );
    }
    await db.insert(security_findings).values(rows);

    const result = await getDashboardStats({
      owner: { userId: user.id },
      slaEnabled: true,
      slaConfig,
    });

    // Findings outside the rolling window and beyond the sample cap still
    // appear in status.fixed, but they do not affect MTTR.
    expect(result.status.fixed).toBe(1002);
    expect(result.mttr.bySeverity.critical).toMatchObject({
      count: 0,
      avgDays: null,
      medianDays: null,
    });
    expect(result.mttr.bySeverity.high).toMatchObject({
      count: 1000,
      avgDays: 1,
      medianDays: 1,
    });
  });
});
