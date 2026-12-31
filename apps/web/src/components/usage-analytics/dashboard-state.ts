import {
  DIMENSION_FILTER_FIELDS,
  GranularitySchema,
  MetricSchema,
} from '@/routers/usage-analytics-schemas';
import {
  parseAccountFilter,
  parseCostSource,
  USAGE_DIMENSIONS,
  VALID_PERIODS,
  VALID_USAGE_VIEWS,
  type AccountFilter,
  type CostSource,
  type Dimension,
  type Granularity,
  type MetricKey,
  type PeriodOption,
  type UsageView,
} from './types';
import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
} from '@kilocode/app-shared/utils';
import { EMPTY_FILTERS, filterKeyForDimension, type UsageFilters } from './usage-query-inputs';

export type DashboardState = {
  period: PeriodOption;
  granularity: Granularity;
  costSource: CostSource;
  chartMetric: MetricKey;
  filters: UsageFilters;
  /** Only applies to organization-wide usage. */
  accountFilter: AccountFilter;
  groupBy: Dimension | 'none';
  personalView: string;
  /**
   * Org-context scope selection. One of:
   *   - `'self'` — the caller's own usage in the page org (default)
   *   - `'all-orgs'` — org-wide aggregate across a parent org + its children
   *   - any other string — an organization id, viewed org-wide
   * Only meaningful in the organization context; ignored in personal context.
   */
  orgScope: string;
  usageView: UsageView;
};

export { ORG_SCOPE_ALL_ORGS, ORG_SCOPE_SELF, PERSONAL_VIEW_ALL_USAGE, PERSONAL_VIEW_PERSONAL_ONLY };

/**
 * Default granularity for the given period. Used to initialize the granularity
 * selector when the period changes.
 */
export function defaultGranularityForPeriod(period: PeriodOption): Granularity {
  switch (period) {
    case 'today':
    case 'yesterday':
    case '7d':
      return 'hour';
    case '30d':
      return 'day';
    case '1y':
      return 'month';
  }
}

/**
 * Resolve the default org scope from the caller-provided defaults. Personal or
 * non-admin organization views default to `'self'`; admins pass the page
 * organization id so the dashboard opens organization-wide.
 */
export function resolveDefaultOrgScope(defaultState?: Partial<DashboardState>): string {
  return defaultState?.orgScope ?? ORG_SCOPE_SELF;
}

/**
 * Resolve the scope URL parameter, falling back to the caller's default rather
 * than always `'self'`. Used for both initial state and popstate restoration.
 */
export function resolveOrgScopeFromParams(
  params: URLSearchParams,
  defaultOrgScope: string
): string {
  return params.get('scope') ?? defaultOrgScope;
}

/**
 * Write or clear the `scope` query parameter. The default scope stays out of
 * the URL so default links remain clean, while an admin explicitly selecting
 * My Usage persists `?scope=self`.
 */
export function serializeOrgScopeParam(
  params: URLSearchParams,
  orgScope: string,
  defaultOrgScope: string
): void {
  if (orgScope && orgScope !== defaultOrgScope) {
    params.set('scope', orgScope);
  } else {
    params.delete('scope');
  }
}

export function serializeFiltersToParams(params: URLSearchParams, filters: UsageFilters): void {
  // Clear existing filter params
  [...params.keys()].forEach(key => {
    if (key.startsWith('filter.')) params.delete(key);
  });

  for (const direction of ['include', 'exclude'] as const) {
    for (const dimension of USAGE_DIMENSIONS) {
      const values = filters[filterKeyForDimension(dimension, direction)];
      if (values.length > 0) {
        params.set(`filter.${direction}.${dimension}`, values.join(','));
      }
    }
  }
}

export function deserializeFiltersFromParams(params: URLSearchParams): UsageFilters {
  const filters: UsageFilters = { ...EMPTY_FILTERS };

  for (const [key, value] of params.entries()) {
    if (!key.startsWith('filter.')) continue;

    const match = key.match(/^filter\.(include|exclude)\.(.+)$/);
    if (!match) continue;

    const [, direction, dimName] = match;
    const values = value.split(',').filter(Boolean);
    if (values.length === 0) continue;

    const dimension = dimName as Dimension;
    if (!USAGE_DIMENSIONS.includes(dimension)) continue;

    const fields = DIMENSION_FILTER_FIELDS[dimension];
    if (direction === 'include') {
      filters[fields.include] = values;
    } else {
      filters[fields.exclude] = values;
    }
  }

  return filters;
}

/** The grouping a `group` URL parameter names, or null when it names none. */
export function parseGroupBy(value: string | null): Dimension | 'none' | null {
  if (value === 'none') return 'none';
  // Links saved when Provider grouped by gateway open the Provider grouping that replaced it.
  if (value === 'provider') return 'inferenceProvider';
  return USAGE_DIMENSIONS.find(dimension => dimension === value) ?? null;
}

/**
 * Parses the dashboard state from URL search params. Shared by the client state
 * hook (initial hydration and browser back/forward restoration) and the server
 * prefetch so all paths resolve the same query inputs.
 */
export function parseDashboardStateFromParams(
  params: URLSearchParams,
  defaultState?: Partial<DashboardState>
): DashboardState {
  const period = VALID_PERIODS.includes(params.get('period') as PeriodOption)
    ? (params.get('period') as PeriodOption)
    : (defaultState?.period ?? ('7d' as PeriodOption));

  const parsedGranularity = GranularitySchema.safeParse(params.get('granularity'));
  const granularity = parsedGranularity.success
    ? parsedGranularity.data
    : (defaultState?.granularity ?? defaultGranularityForPeriod(period));

  const costSource = parseCostSource(params.get('costSource'), defaultState?.costSource);

  const parsedMetric = MetricSchema.safeParse(params.get('metric'));
  const chartMetric = parsedMetric.success
    ? parsedMetric.data
    : (defaultState?.chartMetric ?? ('cost' as MetricKey));

  const groupBy = parseGroupBy(params.get('group')) ?? defaultState?.groupBy ?? 'none';

  const personalView =
    params.get('personalView') ?? defaultState?.personalView ?? PERSONAL_VIEW_PERSONAL_ONLY;

  const orgScope = resolveOrgScopeFromParams(params, resolveDefaultOrgScope(defaultState));

  const usageViewRaw = params.get('view');
  const usageView = VALID_USAGE_VIEWS.includes(usageViewRaw as UsageView)
    ? (usageViewRaw as UsageView)
    : (defaultState?.usageView ?? 'overview');

  const filters = deserializeFiltersFromParams(params);

  return {
    period,
    granularity,
    costSource,
    chartMetric,
    filters,
    accountFilter: parseAccountFilter(params.get('accounts')),
    groupBy,
    personalView,
    orgScope,
    usageView,
  };
}

/**
 * Serializes the dashboard state into URL search params. Shared by the client
 * state hook so URL key names and default-omission rules stay aligned with
 * {@link parseDashboardStateFromParams}.
 */
export function serializeDashboardStateToParams(
  params: URLSearchParams,
  state: DashboardState,
  defaultOrgScope: string
): void {
  params.set('period', state.period);
  params.set('granularity', state.granularity);
  params.set('metric', state.chartMetric);
  params.set('group', state.groupBy);

  if (state.costSource === 'market') {
    params.set('costSource', state.costSource);
  } else {
    params.delete('costSource');
  }

  if (state.accountFilter === 'all') {
    params.delete('accounts');
  } else {
    params.set('accounts', state.accountFilter);
  }

  if (state.personalView && state.personalView !== PERSONAL_VIEW_PERSONAL_ONLY) {
    params.set('personalView', state.personalView);
  } else {
    params.delete('personalView');
  }

  serializeOrgScopeParam(params, state.orgScope, defaultOrgScope);
  // Drop the legacy org-wide param once migrated to `scope` (see dashboard).
  params.delete('viewAs');

  if (state.usageView === 'overview') {
    params.delete('view');
  } else {
    params.set('view', state.usageView);
  }

  serializeFiltersToParams(params, state.filters);
}
