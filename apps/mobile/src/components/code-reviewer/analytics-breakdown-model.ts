import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

type AnalyticsDashboard =
  inferRouterOutputs<MobileRouter>['codeReviews']['analytics']['getDashboard'];

export type AnalyticsBreakdownData = Pick<
  AnalyticsDashboard,
  'impactBreakdown' | 'modelBreakdown' | 'findingBreakdown' | 'securityBreakdown'
>;

type ImpactBreakdown = AnalyticsBreakdownData['impactBreakdown'];
type ComplexityLevel = ImpactBreakdown['complexity'][number]['value'];
type ChangeType = ImpactBreakdown['changeTypes'][number]['value'];
type FindingCategory = AnalyticsBreakdownData['findingBreakdown'][number]['value'];
type SecurityClass = AnalyticsBreakdownData['securityBreakdown'][number]['value'];

type BarColorToken = 'good' | 'warn' | 'destructive' | 'info' | 'mutedForeground';

export type DistributionBarItem = {
  key: string;
  labelKey: string;
  count: number;
  lowConfidenceCount: number;
  colorToken: BarColorToken;
};

const BAR_UNITS = 100;
export const BAR_HEIGHT = 8;

const COMPLEXITY_ORDER = ['low', 'medium', 'high'] as const satisfies readonly ComplexityLevel[];
const IMPACT_ORDER = [
  'low',
  'medium',
  'high',
  'unclassified',
] as const satisfies readonly (keyof ImpactBreakdown['impact'])[];

const IMPACT_LABEL_KEYS = {
  low: 'securityAgent.filter.severityLow',
  medium: 'securityAgent.filter.severityMedium',
  high: 'securityAgent.filter.severityHigh',
  unclassified: 'codeReviewer.analytics.impact.unclassified',
} as const satisfies Record<keyof ImpactBreakdown['impact'], string>;

const IMPACT_COLOR_TOKENS = {
  low: 'info',
  medium: 'warn',
  high: 'destructive',
  unclassified: 'mutedForeground',
} as const satisfies Record<keyof ImpactBreakdown['impact'], BarColorToken>;

const COMPLEXITY_LABEL_KEYS = {
  low: 'securityAgent.filter.severityLow',
  medium: 'securityAgent.filter.severityMedium',
  high: 'securityAgent.filter.severityHigh',
} as const satisfies Record<ComplexityLevel, string>;

const CHANGE_TYPE_LABEL_KEYS = {
  bug_fix: 'codeReviewer.analytics.changeType.bugFix',
  feature: 'usage.filters.dimensions.feature',
  refactor: 'codeReviewer.analytics.changeType.refactor',
  maintenance: 'codeReviewer.analytics.changeType.maintenance',
  dependency: 'codeReviewer.analytics.changeType.dependency',
  test: 'codeReviewer.analytics.changeType.test',
  documentation: 'codeReviewer.focusArea.documentation',
  mixed: 'codeReviewer.analytics.changeType.mixed',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<ChangeType, string>;

const FINDING_CATEGORY_LABEL_KEYS = {
  security: 'codeReviewer.focusArea.security',
  correctness: 'codeReviewer.council.specialistName.correctness',
  reliability: 'codeReviewer.analytics.category.reliability',
  data_integrity: 'codeReviewer.analytics.category.dataIntegrity',
  performance: 'common.performance',
  compatibility: 'codeReviewer.analytics.category.compatibility',
  maintainability: 'codeReviewer.analytics.category.maintainability',
  test_quality: 'codeReviewer.analytics.category.testQuality',
  documentation: 'codeReviewer.focusArea.documentation',
  accessibility: 'codeReviewer.analytics.category.accessibility',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<FindingCategory, string>;

const SECURITY_CLASS_LABEL_KEYS = {
  auth_access: 'codeReviewer.analytics.securityClass.authAccess',
  injection: 'codeReviewer.analytics.securityClass.injection',
  data_protection: 'codeReviewer.analytics.securityClass.dataProtection',
  request_resource_boundary: 'codeReviewer.analytics.securityClass.requestResourceBoundary',
  deserialization_object_integrity:
    'codeReviewer.analytics.securityClass.deserializationObjectIntegrity',
  dependency_supply_chain: 'codeReviewer.analytics.securityClass.dependencySupplyChain',
  memory_safety: 'codeReviewer.analytics.securityClass.memorySafety',
  availability: 'codeReviewer.analytics.securityClass.availability',
  concurrency: 'codeReviewer.analytics.securityClass.concurrency',
  security_configuration: 'codeReviewer.analytics.securityClass.securityConfiguration',
  other: 'agentChat.sessionFilter.platformOther',
} as const satisfies Record<SecurityClass, string>;

export function formatReviewModelName(model: string | null): string | null {
  const trimmed = model?.trim();
  if (!trimmed) {
    return null;
  }
  const [, ...withoutProvider] = trimmed.split('/');
  const display = withoutProvider.join('/');
  return display.length > 0 ? display : trimmed;
}

export function buildImpactItems(impactBreakdown: ImpactBreakdown): DistributionBarItem[] {
  return IMPACT_ORDER.map(value => ({
    key: value,
    labelKey: IMPACT_LABEL_KEYS[value],
    count: impactBreakdown.impact[value],
    lowConfidenceCount: 0,
    colorToken: IMPACT_COLOR_TOKENS[value],
  }));
}

export function buildComplexityItems(impactBreakdown: ImpactBreakdown): DistributionBarItem[] {
  const byValue = new Map(impactBreakdown.complexity.map(row => [row.value, row] as const));
  return COMPLEXITY_ORDER.map(value => {
    const row = byValue.get(value);
    return {
      key: value,
      labelKey: COMPLEXITY_LABEL_KEYS[value],
      count: row?.count ?? 0,
      lowConfidenceCount: row?.lowConfidenceCount ?? 0,
      colorToken: 'good' as const,
    };
  });
}

export function buildChangeTypeItems(impactBreakdown: ImpactBreakdown): DistributionBarItem[] {
  return [...impactBreakdown.changeTypes]
    .sort((left, right) => right.count - left.count || left.value.localeCompare(right.value))
    .map(row => ({
      key: row.value,
      labelKey: CHANGE_TYPE_LABEL_KEYS[row.value],
      count: row.count,
      lowConfidenceCount: row.lowConfidenceCount,
      colorToken: 'info' as const,
    }));
}

export function findingCategoryLabelKey(value: FindingCategory): string {
  return FINDING_CATEGORY_LABEL_KEYS[value];
}

export function securityClassLabelKey(value: SecurityClass): string {
  return SECURITY_CLASS_LABEL_KEYS[value];
}

export function barWidthUnits(count: number, maxCount: number): number {
  if (count <= 0 || maxCount <= 0) {
    return 0;
  }
  return Math.min((count / maxCount) * BAR_UNITS, BAR_UNITS);
}

export function barRectX(widthUnits: number, rtl: boolean): number {
  const clamped = Math.max(0, Math.min(widthUnits, BAR_UNITS));
  return rtl ? BAR_UNITS - clamped : 0;
}

export function stackedSegmentLayout<T extends string>(
  segments: readonly Readonly<{ key: T; count: number }>[],
  maxTotal: number,
  rtl: boolean
): { key: T; x: number; width: number }[] {
  const scale = maxTotal > 0 ? maxTotal : 1;
  let offset = 0;
  const layout: { key: T; x: number; width: number }[] = [];
  for (const segment of segments) {
    if (segment.count > 0) {
      const width = Math.min((segment.count / scale) * BAR_UNITS, BAR_UNITS);
      const x = rtl ? Math.max(0, BAR_UNITS - offset - width) : offset;
      layout.push({ key: segment.key, x, width });
      offset += width;
    }
  }
  return layout;
}
