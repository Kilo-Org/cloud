import { describe, expect, it } from 'vitest';

import {
  buildSecurityDashboardMetricValues,
  buildSecurityDashboardMetrics,
  getActionPostureCounts,
  getSlaComplianceTone,
  type DashboardStats,
} from './dashboard';

function makeStats(overrides: Partial<DashboardStats> = {}): DashboardStats {
  return {
    sla: {
      overall: { total: 10, withinSla: 7, overdue: 3 },
      bySeverity: {
        critical: { overdue: 1 },
        high: { overdue: 1 },
        medium: { overdue: 1 },
        low: { overdue: 0 },
      },
      dueSoon: { total: 4, exploitable: 2 },
      untrackedCount: 5,
    },
    severity: { critical: 2, high: 3, medium: 1, low: 0 },
    analysis: {
      total: 10,
      exploitable: 2,
      needsReview: 3,
      triageComplete: 1,
      analyzing: 1,
      notAnalyzed: 1,
      failed: 1,
    },
    ...overrides,
  } satisfies DashboardStats;
}

describe('getSlaComplianceTone', () => {
  it('maps compliance percentages to the canonical tone boundaries', () => {
    expect(getSlaComplianceTone(0)).toBe('danger');
    expect(getSlaComplianceTone(69)).toBe('danger');
    expect(getSlaComplianceTone(70)).toBe('warning');
    expect(getSlaComplianceTone(89)).toBe('warning');
    expect(getSlaComplianceTone(90)).toBe('neutral');
    expect(getSlaComplianceTone(100)).toBe('neutral');
  });
});

describe('getActionPostureCounts', () => {
  it('derives posture counts and decision percentage from analysis totals', () => {
    expect(
      getActionPostureCounts({
        total: 10,
        exploitable: 2,
        needsReview: 3,
        triageComplete: 1,
        analyzing: 1,
        notAnalyzed: 1,
        failed: 1,
      })
    ).toEqual({
      total: 10,
      exploitable: 2,
      decisionsPending: 3,
      analysisIncomplete: 4,
      noImmediateAction: 1,
      decisionPercentage: 30,
    });
  });

  it('returns zero percentage and no immediate action when no findings exist', () => {
    expect(
      getActionPostureCounts({
        total: 0,
        exploitable: 0,
        needsReview: 0,
        triageComplete: 0,
        analyzing: 0,
        notAnalyzed: 0,
        failed: 0,
      })
    ).toEqual({
      total: 0,
      exploitable: 0,
      decisionsPending: 0,
      analysisIncomplete: 0,
      noImmediateAction: 0,
      decisionPercentage: 0,
    });
  });

  it('clamps noImmediateAction at zero when buckets exceed the total', () => {
    const counts = getActionPostureCounts({
      total: 2,
      exploitable: 2,
      needsReview: 2,
      triageComplete: 1,
      analyzing: 0,
      notAnalyzed: 0,
      failed: 0,
    });

    expect(counts.noImmediateAction).toBe(0);
  });
});

describe('buildSecurityDashboardMetricValues', () => {
  it('derives shared counts, severity buckets, percentage, and tones once', () => {
    expect(buildSecurityDashboardMetricValues(makeStats(), true)).toEqual({
      openFindings: {
        count: 10,
        severity: { critical: 2, high: 3, mediumLow: 1 },
        tone: 'danger',
      },
      exploitable: { count: 2, tone: 'danger' },
      needsReview: { count: 3, tone: 'warning' },
      analysisIncomplete: { count: 4, tone: 'neutral' },
      slaCompliance: {
        measured: true,
        percentage: 70,
        withinSla: 7,
        total: 10,
        tone: 'warning',
      },
      deadlinePassed: {
        count: 3,
        severity: { critical: 1, high: 1, mediumLow: 1 },
        tone: 'danger',
      },
      dueSoon: { count: 4, exploitable: 2, tone: 'warning' },
      noDeadline: { count: 5, tone: 'neutral' },
    });
  });

  it('marks SLA compliance unmeasured when there are no tracked deadlines', () => {
    const emptySla = buildSecurityDashboardMetricValues(
      makeStats({
        sla: {
          overall: { total: 0, withinSla: 0, overdue: 0 },
          bySeverity: {
            critical: { overdue: 0 },
            high: { overdue: 0 },
            medium: { overdue: 0 },
            low: { overdue: 0 },
          },
          dueSoon: { total: 0, exploitable: 0 },
          untrackedCount: 0,
        },
      }),
      true
    );

    expect(emptySla.slaCompliance).toEqual({
      measured: false,
      percentage: null,
      withinSla: 0,
      total: 0,
      tone: 'neutral',
    });
  });
});

describe('buildSecurityDashboardMetrics', () => {
  it('builds severity-based metrics when SLA tracking is disabled', () => {
    const data = makeStats();

    expect(buildSecurityDashboardMetrics(data, false)).toEqual([
      {
        id: 'openFindings',
        label: 'Open findings',
        value: '10',
        detail: '2 critical, 3 high, 1 medium & low',
        tone: 'danger',
      },
      {
        id: 'exploitable',
        label: 'Confirmed exploitable',
        value: '2',
        detail: 'Project risk confirmed by analysis',
        tone: 'danger',
      },
      {
        id: 'needsReview',
        label: 'Needs your review',
        value: '3',
        detail: 'Human decision required',
        tone: 'warning',
      },
      {
        id: 'analysisIncomplete',
        label: 'Analysis not complete',
        // triageComplete(1) + analyzing(1) + notAnalyzed(1) + failed(1)
        value: '4',
        detail: 'Project risk still unknown',
        tone: 'neutral',
      },
    ]);
  });

  it('builds SLA-based metrics when SLA tracking is enabled', () => {
    const data = makeStats();

    expect(buildSecurityDashboardMetrics(data, true)).toEqual([
      {
        id: 'slaCompliance',
        label: 'SLA compliance',
        // round(7 / 10 * 100)
        value: '70%',
        detail: '7 of 10 within deadline',
        tone: 'warning',
      },
      {
        id: 'deadlinePassed',
        label: 'Deadline passed',
        value: '3',
        detail: '1 critical, 1 high, 1 medium & low',
        tone: 'danger',
      },
      {
        id: 'dueSoon',
        label: 'Due this week',
        value: '4',
        detail: '2 confirmed exploitable',
        tone: 'warning',
      },
      {
        id: 'noDeadline',
        label: 'No deadline',
        value: '5',
        detail: 'Review SLA assignment',
        tone: 'neutral',
      },
    ]);
  });

  it('omits the medium & low bucket while no medium or low finding is counted', () => {
    const data = makeStats({
      severity: { critical: 2, high: 3, medium: 0, low: 0 },
      sla: {
        overall: { total: 10, withinSla: 7, overdue: 2 },
        bySeverity: {
          critical: { overdue: 1 },
          high: { overdue: 1 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 4, exploitable: 2 },
        untrackedCount: 5,
      },
    });

    const [openFindings] = buildSecurityDashboardMetrics(data, false);
    const deadlinePassed = buildSecurityDashboardMetrics(data, true)[1];

    expect(openFindings?.detail).toBe('2 critical, 3 high');
    expect(deadlinePassed?.detail).toBe('1 critical, 1 high');
  });

  it('reports "Not measured" instead of dividing by zero when there are no SLA-tracked findings', () => {
    const data = makeStats({
      sla: {
        overall: { total: 0, withinSla: 0, overdue: 0 },
        bySeverity: {
          critical: { overdue: 0 },
          high: { overdue: 0 },
          medium: { overdue: 0 },
          low: { overdue: 0 },
        },
        dueSoon: { total: 0, exploitable: 0 },
        untrackedCount: 0,
      },
    });

    const [complianceMetric] = buildSecurityDashboardMetrics(data, true);
    expect(complianceMetric).toEqual({
      id: 'slaCompliance',
      label: 'SLA compliance',
      value: 'Not measured',
      detail: 'No findings with an SLA deadline yet',
      tone: 'neutral',
    });
  });
});
