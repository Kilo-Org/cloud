/**
 * Usage analytics dimension filters shared by the web and mobile dashboards.
 *
 * `USAGE_DIMENSION_FILTER_FIELDS` is the single mapping from router dimensions
 * (including the deprecated `provider` and `autoModel` dimensions) to their
 * include/exclude filter field names. UI surfaces render `USAGE_UI_DIMENSIONS`
 * in this order and derive their filter state from the mapping.
 */

export const USAGE_UI_DIMENSIONS = [
  'feature',
  'model',
  'mode',
  'user',
  'inferenceProvider',
  'project',
] as const;

export type UsageUiDimension = (typeof USAGE_UI_DIMENSIONS)[number];

/**
 * Server row cap for a single usage analytics table read. Exposed through
 * `@kilocode/app-shared/utils` so the web schema and mobile table hook share
 * one value and the truncation check cannot drift from the server limit.
 */
export const MAX_USAGE_TABLE_LIMIT = 10_000;

export type UsageFilterDirection = 'include' | 'exclude';

export const USAGE_DIMENSION_FILTER_FIELDS = {
  feature: { include: 'features', exclude: 'excludedFeatures' },
  model: { include: 'models', exclude: 'excludedModels' },
  autoModel: { include: 'autoModels', exclude: 'excludedAutoModels' },
  mode: { include: 'modes', exclude: 'excludedModes' },
  provider: { include: 'providers', exclude: 'excludedProviders' },
  inferenceProvider: {
    include: 'inferenceProviders',
    exclude: 'excludedInferenceProviders',
  },
  project: { include: 'projects', exclude: 'excludedProjects' },
  user: { include: 'userIds', exclude: 'excludedUserIds' },
} as const;

type UiDimensionFilterFields = (typeof USAGE_DIMENSION_FILTER_FIELDS)[UsageUiDimension];

export type UsageFilterKey =
  | UiDimensionFilterFields['include']
  | UiDimensionFilterFields['exclude'];

export const USAGE_FILTER_KEYS: readonly UsageFilterKey[] = USAGE_UI_DIMENSIONS.flatMap(
  (dimension): UsageFilterKey[] => {
    const { include, exclude } = USAGE_DIMENSION_FILTER_FIELDS[dimension];
    return [include, exclude];
  }
);

export type UsageFilters = { [K in UsageFilterKey]: string[] };

export type UsageFiltersInput = Partial<Record<UsageFilterKey, string[]>>;

export function createEmptyUsageFilters(): UsageFilters {
  const filters = {} as UsageFilters;
  for (const key of USAGE_FILTER_KEYS) {
    filters[key] = [];
  }
  return filters;
}

export const EMPTY_USAGE_FILTERS: UsageFilters = createEmptyUsageFilters();

export function usageFilterKeyFor(
  dimension: UsageUiDimension,
  direction: UsageFilterDirection
): UsageFilterKey {
  return USAGE_DIMENSION_FILTER_FIELDS[dimension][direction];
}

export function pickUsageFiltersInput(filters: UsageFilters): UsageFiltersInput {
  const input: UsageFiltersInput = {};
  for (const key of USAGE_FILTER_KEYS) {
    const values = filters[key];
    if (values.length > 0) {
      input[key] = values;
    }
  }
  return input;
}
