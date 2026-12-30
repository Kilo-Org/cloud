import type { SecuritySeverity as Severity } from './filters';

// Structural shape of the `securityAgent.getDashboardStats` tRPC output —
// only the fields this module and mobile's localized metrics read. Verified
// against apps/web/src/lib/security-agent/db/dashboard-stats.ts' DashboardStats
// return type, which mobile's tRPC output mirrors.
export type DashboardStats = {
  analysis: {
    total: number;
    exploitable: number;
    needsReview: number;
    triageComplete: number;
    analyzing: number;
    notAnalyzed: number;
    failed: number;
  };
  severity: Record<Severity, number>;
  sla: {
    overall: { total: number; withinSla: number; overdue: number };
    bySeverity: Record<Severity, { overdue: number }>;
    dueSoon: { total: number; exploitable: number };
    untrackedCount: number;
  };
};

export type DashboardMetricTone = 'danger' | 'warning' | 'neutral';

// Stable identifiers so consumers can attach presentation (e.g. web's icon
// per metric) without depending on array order. Named `id`, not `key`, so
// spreading a metric into JSX doesn't collide with React's reserved prop.
export type DashboardMetricKey =
  | 'openFindings'
  | 'exploitable'
  | 'needsReview'
  | 'analysisIncomplete'
  | 'slaCompliance'
  | 'deadlinePassed'
  | 'dueSoon'
  | 'noDeadline';

type DashboardMetric = {
  id: DashboardMetricKey;
  label: string;
  value: string;
  detail: string;
  tone: DashboardMetricTone;
};

// Ported from apps/web/src/components/security-agent/SecurityDashboard.tsx:110
export function getAnalysisIncompleteCount(analysis: DashboardStats['analysis']): number {
  return analysis.triageComplete + analysis.analyzing + analysis.notAnalyzed + analysis.failed;
}

export function getSlaComplianceTone(compliance: number): DashboardMetricTone {
  if (compliance < 70) {
    return 'danger';
  }
  return compliance < 90 ? 'warning' : 'neutral';
}

export type SecurityActionPostureCounts = {
  total: number;
  exploitable: number;
  decisionsPending: number;
  analysisIncomplete: number;
  noImmediateAction: number;
  decisionPercentage: number;
};

export function getActionPostureCounts(
  analysis: DashboardStats['analysis']
): SecurityActionPostureCounts {
  const total = analysis.total;
  const decisionsPending = analysis.needsReview;
  const analysisIncomplete = getAnalysisIncompleteCount(analysis);
  return {
    total,
    exploitable: analysis.exploitable,
    decisionsPending,
    analysisIncomplete,
    noImmediateAction: Math.max(
      0,
      total - analysis.exploitable - decisionsPending - analysisIncomplete
    ),
    decisionPercentage: total > 0 ? Math.round((decisionsPending / total) * 100) : 0,
  };
}

export type SecuritySeverityBreakdown = {
  critical: number;
  high: number;
  mediumLow: number;
};

export type SecurityDashboardMetricValues = {
  openFindings: {
    count: number;
    severity: SecuritySeverityBreakdown;
    tone: DashboardMetricTone;
  };
  exploitable: { count: number; tone: DashboardMetricTone };
  needsReview: { count: number; tone: DashboardMetricTone };
  analysisIncomplete: { count: number; tone: DashboardMetricTone };
  slaCompliance: {
    measured: boolean;
    percentage: number | null;
    withinSla: number;
    total: number;
    tone: DashboardMetricTone;
  };
  deadlinePassed: {
    count: number;
    severity: SecuritySeverityBreakdown;
    tone: DashboardMetricTone;
  };
  dueSoon: { count: number; exploitable: number; tone: DashboardMetricTone };
  noDeadline: { count: number; tone: DashboardMetricTone };
};

function toSeverityBreakdown(counts: Record<Severity, number>): SecuritySeverityBreakdown {
  return {
    critical: counts.critical,
    high: counts.high,
    mediumLow: counts.medium + counts.low,
  };
}

/**
 * Single source of truth for every value, breakdown, and tone shown on the
 * Security dashboard. Both the English `buildSecurityDashboardMetrics` helper
 * and mobile's localized metric builder derive from these values so the two
 * surfaces cannot disagree about a number or its tone.
 */
export function buildSecurityDashboardMetricValues(
  data: DashboardStats,
  _slaEnabled: boolean
): SecurityDashboardMetricValues {
  // With no SLA-tracked findings there's nothing to divide — showing "100%"
  // reads as "fully compliant" when compliance was never actually measured.
  const measured = data.sla.overall.total > 0;
  const percentage = measured
    ? Math.round((data.sla.overall.withinSla / data.sla.overall.total) * 100)
    : null;

  return {
    openFindings: {
      count: data.analysis.total,
      severity: toSeverityBreakdown(data.severity),
      tone: 'danger',
    },
    exploitable: { count: data.analysis.exploitable, tone: 'danger' },
    needsReview: { count: data.analysis.needsReview, tone: 'warning' },
    analysisIncomplete: {
      count: getAnalysisIncompleteCount(data.analysis),
      tone: 'neutral',
    },
    slaCompliance: {
      measured,
      percentage,
      withinSla: data.sla.overall.withinSla,
      total: data.sla.overall.total,
      tone: percentage === null ? 'neutral' : getSlaComplianceTone(percentage),
    },
    deadlinePassed: {
      count: data.sla.overall.overdue,
      severity: toSeverityBreakdown({
        critical: data.sla.bySeverity.critical.overdue,
        high: data.sla.bySeverity.high.overdue,
        medium: data.sla.bySeverity.medium.overdue,
        low: data.sla.bySeverity.low.overdue,
      }),
      tone: data.sla.overall.overdue > 0 ? 'danger' : 'neutral',
    },
    dueSoon: {
      count: data.sla.dueSoon.total,
      exploitable: data.sla.dueSoon.exploitable,
      tone: data.sla.dueSoon.total > 0 ? 'warning' : 'neutral',
    },
    noDeadline: { count: data.sla.untrackedCount, tone: 'neutral' },
  };
}

// Every finding belongs to one of the four severities, so a detail line that
// names only critical and high leaves the rest of the tile's number unexplained.
// The combined bucket is omitted while it is empty, and mobile words the same
// two shapes through its own catalog keys.
function severityBreakdownDetail(breakdown: SecuritySeverityBreakdown): string {
  const summary = `${breakdown.critical} critical, ${breakdown.high} high`;
  return breakdown.mediumLow > 0 ? `${summary}, ${breakdown.mediumLow} medium & low` : summary;
}

// Formulas mirror apps/web/src/components/security-agent/SecurityDashboard.tsx:398
// (buildDashboardMetrics) — kept in sync deliberately; do not copy web class
// names or icons into this pure helper.
export function buildSecurityDashboardMetrics(
  data: DashboardStats,
  slaEnabled: boolean,
  values: SecurityDashboardMetricValues = buildSecurityDashboardMetricValues(data, slaEnabled)
): DashboardMetric[] {
  if (!slaEnabled) {
    return [
      {
        id: 'openFindings',
        label: 'Open findings',
        value: String(values.openFindings.count),
        detail: severityBreakdownDetail(values.openFindings.severity),
        tone: values.openFindings.tone,
      },
      {
        id: 'exploitable',
        label: 'Confirmed exploitable',
        value: String(values.exploitable.count),
        detail: 'Project risk confirmed by analysis',
        tone: values.exploitable.tone,
      },
      {
        id: 'needsReview',
        label: 'Needs your review',
        value: String(values.needsReview.count),
        detail: 'Human decision required',
        tone: values.needsReview.tone,
      },
      {
        id: 'analysisIncomplete',
        label: 'Analysis not complete',
        value: String(values.analysisIncomplete.count),
        detail: 'Project risk still unknown',
        tone: values.analysisIncomplete.tone,
      },
    ];
  }

  return [
    {
      id: 'slaCompliance',
      label: 'SLA compliance',
      value:
        values.slaCompliance.percentage === null
          ? 'Not measured'
          : `${values.slaCompliance.percentage}%`,
      detail: values.slaCompliance.measured
        ? `${values.slaCompliance.withinSla} of ${values.slaCompliance.total} within deadline`
        : 'No findings with an SLA deadline yet',
      tone: values.slaCompliance.tone,
    },
    {
      id: 'deadlinePassed',
      label: 'Deadline passed',
      value: String(values.deadlinePassed.count),
      detail: severityBreakdownDetail(values.deadlinePassed.severity),
      tone: values.deadlinePassed.tone,
    },
    {
      id: 'dueSoon',
      label: 'Due this week',
      value: String(values.dueSoon.count),
      detail: `${values.dueSoon.exploitable} confirmed exploitable`,
      tone: values.dueSoon.tone,
    },
    {
      id: 'noDeadline',
      label: 'No deadline',
      value: String(values.noDeadline.count),
      detail: values.noDeadline.count > 0 ? 'Review SLA assignment' : 'All open findings tracked',
      tone: values.noDeadline.tone,
    },
  ];
}
