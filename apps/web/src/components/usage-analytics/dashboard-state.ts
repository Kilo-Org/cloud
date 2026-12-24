import { GranularitySchema, MetricSchema } from '@/routers/usage-analytics-schemas';
import {
  parseAccountFilter,
  parseCostSource,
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
import { EMPTY_FILTERS, type UsageFilters } from './usage-query-inputs';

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

export const ORG_SCOPE_SELF = 'self';
export const ORG_SCOPE_ALL_ORGS = 'all-orgs';

export const PERSONAL_VIEW_PERSONAL_ONLY = 'personal-only';
export const PERSONAL_VIEW_ALL_USAGE = 'all-usage';

const VALID_DIMENSIONS: Dimension[] = [
  'feature',
  'model',
  'mode',
  'user',
  'inferenceProvider',
  'project',
];

const INCLUDE_DIM_KEYS: (keyof UsageFilters)[] = [
  'features',
  'models',
  'modes',
  'userIds',
  'inferenceProviders',
  'projects',
];

const EXCLUDE_DIM_KEYS: (keyof UsageFilters)[] = [
  'excludedFeatures',
  'excludedModels',
  'excludedModes',
  'excludedUserIds',
  'excludedInferenceProviders',
  'excludedProjects',
];

const DIM_KEY_TO_NAME: Record<string, Dimension> = {
  features: 'feature',
  models: 'model',
  modes: 'mode',
  userIds: 'user',
  inferenceProviders: 'inferenceProvider',
  projects: 'project',
  excludedFeatures: 'feature',
  excludedModels: 'model',
  excludedModes: 'mode',
  excludedUserIds: 'user',
  excludedInferenceProviders: 'inferenceProvider',
  excludedProjects: 'project',
};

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

  for (const key of INCLUDE_DIM_KEYS) {
    const values = filters[key];
    if (values.length > 0) {
      params.set(`filter.include.${DIM_KEY_TO_NAME[key]}`, values.join(','));
    }
  }
  for (const key of EXCLUDE_DIM_KEYS) {
    const values = filters[key];
    if (values.length > 0) {
      params.set(`filter.exclude.${DIM_KEY_TO_NAME[key]}`, values.join(','));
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

    const dim = dimName as Dimension;
    if (!VALID_DIMENSIONS.includes(dim)) continue;

    if (direction === 'include') {
      switch (dim) {
        case 'feature':
          filters.features = values;
          break;
        case 'model':
          filters.models = values;
          break;
        case 'mode':
          filters.modes = values;
          break;
        case 'user':
          filters.userIds = values;
          break;
        case 'inferenceProvider':
          filters.inferenceProviders = values;
          break;
        case 'project':
          filters.projects = values;
          break;
      }
    } else {
      switch (dim) {
        case 'feature':
          filters.excludedFeatures = values;
          break;
        case 'model':
          filters.excludedModels = values;
          break;
        case 'mode':
          filters.excludedModes = values;
          break;
        case 'user':
          filters.excludedUserIds = values;
          break;
        case 'inferenceProvider':
          filters.excludedInferenceProviders = values;
          break;
        case 'project':
          filters.excludedProjects = values;
          break;
      }
    }
  }

  return filters;
}

export function isValidDimension(value: string): value is Dimension {
  return VALID_DIMENSIONS.includes(value as Dimension);
}

/**
 * Parses the dashboard's initial state from URL search params. Shared by the
 * client state hook and the server prefetch so both resolve the same query
 * inputs on first render.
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

  // Links saved when Provider grouped by gateway open the Provider grouping that replaced it.
  const groupParam = params.get('group');
  const groupByRaw = groupParam === 'provider' ? 'inferenceProvider' : groupParam;
  const groupBy =
    groupByRaw === 'none' || isValidDimension(groupByRaw ?? '')
      ? (groupByRaw as Dimension | 'none')
      : (defaultState?.groupBy ?? ('none' as const));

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
