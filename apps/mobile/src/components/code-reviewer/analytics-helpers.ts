import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

export type CodeReviewAnalyticsDashboard =
  inferRouterOutputs<MobileRouter>['codeReviews']['analytics']['getDashboard'];

export type CodeReviewAnalyticsRepositoryRow = CodeReviewAnalyticsDashboard['repositories'][number];

export type CodeReviewAnalyticsContributorRow =
  CodeReviewAnalyticsDashboard['contributors']['rows'][number];

export type SortDirection = 'ascending' | 'descending';

export type RepositorySortKey =
  | 'repository'
  | 'trackedPrsOrMrs'
  | 'estimatedImpactPoints'
  | 'highImpactChanges'
  | 'criticalFindings'
  | 'warningFindings'
  | 'suggestionFindings';

export type ContributorSortKey =
  | 'displayName'
  | 'prsWithoutCriticalFindings'
  | 'trackedPrs'
  | 'estimatedImpactPoints'
  | 'highImpactPrs'
  | 'criticalFindings'
  | 'warningFindings'
  | 'suggestionFindings';

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(100, Math.max(0, value));
}

/** A bar width as a 0-100 percentage; malformed and non-positive figures paint nothing. */
export function barWidthPercent(count: number, max: number): number {
  if (!Number.isFinite(count) || !Number.isFinite(max) || count <= 0 || max <= 0) {
    return 0;
  }
  return clampPercent((count / max) * 100);
}

type SeveritySegmentPercents = Readonly<{
  critical: number;
  warning: number;
  suggestion: number;
}>;

/** Three stacked severity segment widths, each clamped to the 0-100 view box. */
export function severitySegmentPercents(
  row: Readonly<{ critical: number; warning: number; suggestion: number }>,
  maxTotal: number
): SeveritySegmentPercents {
  return {
    critical: barWidthPercent(row.critical, maxTotal),
    warning: barWidthPercent(row.warning, maxTotal),
    suggestion: barWidthPercent(row.suggestion, maxTotal),
  };
}

/** Strip the provider prefix from a model id, or name the missing metadata. */
export function formatReviewModelName(model: string | null, unavailable: string): string {
  const trimmed = model?.trim();
  if (!trimmed) {
    return unavailable;
  }
  const [, ...withoutProvider] = trimmed.split('/');
  const display = withoutProvider.join('/');
  return display.length > 0 ? display : trimmed;
}

/**
 * Keep a selected repository only while the current non-placeholder response
 * still offers it; a stale name from the previous platform/period is cleared.
 */
export function resolveRepositorySelection(
  selected: string | undefined,
  options: readonly string[],
  isPlaceholderData: boolean
): string | undefined {
  if (selected === undefined) {
    return undefined;
  }
  if (isPlaceholderData) {
    return selected;
  }
  return options.includes(selected) ? selected : undefined;
}

/** Toggle direction when the active sort key is picked again; otherwise use its default. */
export function nextSortDirection(
  current: Readonly<{ key: string; direction: SortDirection }>,
  selectedKey: string,
  defaultDirection: SortDirection
): SortDirection {
  if (current.key !== selectedKey) {
    return defaultDirection;
  }
  return current.direction === 'ascending' ? 'descending' : 'ascending';
}

function compareNumbers(left: number, right: number, direction: SortDirection): number {
  return direction === 'ascending' ? left - right : right - left;
}

function compareText(left: string, right: string, direction: SortDirection): number {
  const result = left.localeCompare(right);
  return direction === 'ascending' ? result : -result;
}

export function sortRepositoryRows(
  rows: readonly CodeReviewAnalyticsRepositoryRow[],
  key: RepositorySortKey,
  direction: SortDirection
): CodeReviewAnalyticsRepositoryRow[] {
  return [...rows].sort((left, right) => {
    let result = 0;
    switch (key) {
      case 'repository': {
        result = compareText(left.repository, right.repository, direction);
        break;
      }
      case 'trackedPrsOrMrs': {
        result = compareNumbers(left.trackedPrsOrMrs, right.trackedPrsOrMrs, direction);
        break;
      }
      case 'estimatedImpactPoints': {
        result = compareNumbers(left.estimatedImpactPoints, right.estimatedImpactPoints, direction);
        break;
      }
      case 'highImpactChanges': {
        result = compareNumbers(left.highImpactChanges, right.highImpactChanges, direction);
        break;
      }
      case 'criticalFindings': {
        result = compareNumbers(left.criticalFindings, right.criticalFindings, direction);
        break;
      }
      case 'warningFindings': {
        result = compareNumbers(left.warningFindings, right.warningFindings, direction);
        break;
      }
      case 'suggestionFindings': {
        result = compareNumbers(left.suggestionFindings, right.suggestionFindings, direction);
        break;
      }
      default: {
        result = 0;
        break;
      }
    }
    return result || left.repository.localeCompare(right.repository);
  });
}

export function sortContributorRows(
  rows: readonly CodeReviewAnalyticsContributorRow[],
  key: ContributorSortKey,
  direction: SortDirection
): CodeReviewAnalyticsContributorRow[] {
  return [...rows].sort((left, right) => {
    if (left.limitedData !== right.limitedData) {
      return left.limitedData ? 1 : -1;
    }
    let result = 0;
    switch (key) {
      case 'displayName': {
        result = compareText(left.displayName, right.displayName, direction);
        break;
      }
      case 'prsWithoutCriticalFindings': {
        result = compareNumbers(
          left.prsWithoutCriticalFindings,
          right.prsWithoutCriticalFindings,
          direction
        );
        break;
      }
      case 'trackedPrs': {
        result = compareNumbers(left.trackedPrs, right.trackedPrs, direction);
        break;
      }
      case 'estimatedImpactPoints': {
        result = compareNumbers(left.estimatedImpactPoints, right.estimatedImpactPoints, direction);
        break;
      }
      case 'highImpactPrs': {
        result = compareNumbers(left.highImpactPrs, right.highImpactPrs, direction);
        break;
      }
      case 'criticalFindings': {
        result = compareNumbers(left.criticalFindings, right.criticalFindings, direction);
        break;
      }
      case 'warningFindings': {
        result = compareNumbers(left.warningFindings, right.warningFindings, direction);
        break;
      }
      case 'suggestionFindings': {
        result = compareNumbers(left.suggestionFindings, right.suggestionFindings, direction);
        break;
      }
      default: {
        result = 0;
        break;
      }
    }
    return result || left.contributorKey.localeCompare(right.contributorKey);
  });
}
