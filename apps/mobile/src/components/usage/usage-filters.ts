import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';

import { type UsageScope } from '@/lib/hooks/use-usage-analytics';

import { foldForSearch } from '../../i18n/fold-for-search';

/**
 * The dimensions the usage analytics dashboard can filter by. User filtering is
 * only meaningful for an organization-wide reader; `dimensionsForScope` keeps
 * it out of personal and self views.
 */
export type UsageDimension =
  | 'feature'
  | 'model'
  | 'mode'
  | 'inferenceProvider'
  | 'project'
  | 'user';

export type UsageFilterDirection = 'include' | 'exclude';

/** The same twelve filter lists the web dashboard forwards to tRPC. */
export type UsageFilters = {
  features: string[];
  excludedFeatures: string[];
  models: string[];
  excludedModels: string[];
  modes: string[];
  excludedModes: string[];
  userIds: string[];
  excludedUserIds: string[];
  inferenceProviders: string[];
  excludedInferenceProviders: string[];
  projects: string[];
  excludedProjects: string[];
};

type FilterKey = keyof UsageFilters;

type UsageAnalyticsFilterInput = Partial<Record<FilterKey, string[]>>;

const DIMENSION_FILTER_KEYS = {
  feature: { include: 'features', exclude: 'excludedFeatures' },
  model: { include: 'models', exclude: 'excludedModels' },
  mode: { include: 'modes', exclude: 'excludedModes' },
  user: { include: 'userIds', exclude: 'excludedUserIds' },
  inferenceProvider: { include: 'inferenceProviders', exclude: 'excludedInferenceProviders' },
  project: { include: 'projects', exclude: 'excludedProjects' },
} as const satisfies Record<UsageDimension, Readonly<{ include: FilterKey; exclude: FilterKey }>>;

const FILTER_KEYS = [
  'features',
  'excludedFeatures',
  'models',
  'excludedModels',
  'modes',
  'excludedModes',
  'userIds',
  'excludedUserIds',
  'inferenceProviders',
  'excludedInferenceProviders',
  'projects',
  'excludedProjects',
] as const satisfies readonly FilterKey[];

/** Chip order: the web dashboard's field order, with include before exclude. */
const DIMENSION_ORDER: readonly UsageDimension[] = [
  'feature',
  'model',
  'mode',
  'user',
  'inferenceProvider',
  'project',
];

const PERSONAL_DIMENSIONS: readonly UsageDimension[] = [
  'feature',
  'model',
  'mode',
  'inferenceProvider',
  'project',
];

const ORG_WIDE_DIMENSIONS: readonly UsageDimension[] = [
  'feature',
  'model',
  'mode',
  'user',
  'inferenceProvider',
  'project',
];

export const EMPTY_USAGE_FILTERS: UsageFilters = {
  features: [],
  excludedFeatures: [],
  models: [],
  excludedModels: [],
  modes: [],
  excludedModes: [],
  userIds: [],
  excludedUserIds: [],
  inferenceProviders: [],
  excludedInferenceProviders: [],
  projects: [],
  excludedProjects: [],
};

export type ActiveUsageFilter = {
  dimension: UsageDimension;
  direction: UsageFilterDirection;
  value: string;
};

/** Whether the scope may filter by the user dimension at all. */
export function dimensionsForScope(scope: UsageScope): readonly UsageDimension[] {
  return scope.kind === 'organization' && scope.orgWide ? ORG_WIDE_DIMENSIONS : PERSONAL_DIMENSIONS;
}

/** Stable identity of a usage scope, for resetting UI state that belongs to it. */
export function usageScopeKey(scope: UsageScope): string {
  return scope.kind === 'personal'
    ? 'personal'
    : `organization:${scope.organizationId}:${scope.orgWide ? 'all' : 'self'}`;
}

/** The filter-list key one dimension and direction writes into. */
function filterKeyFor(dimension: UsageDimension, direction: UsageFilterDirection): FilterKey {
  return DIMENSION_FILTER_KEYS[dimension][direction];
}

/** The filter lists the server accepts for the active dimension filters. */
export function filterValuesFor(
  filters: UsageFilters,
  dimension: UsageDimension,
  direction: UsageFilterDirection
): readonly string[] {
  return filters[filterKeyFor(dimension, direction)];
}

/** The tRPC input fragment for the active filters, omitting empty lists. */
export function toUsageAnalyticsFilterInput(filters: UsageFilters) {
  const input: UsageAnalyticsFilterInput = {};
  for (const key of FILTER_KEYS) {
    const values = filters[key];
    if (values.length > 0) {
      input[key] = values;
    }
  }
  return input;
}

export function hasActiveUsageFilters(filters: UsageFilters): boolean {
  return FILTER_KEYS.some(key => filters[key].length > 0);
}

/** Every active filter in stable order, for the active chip row. */
export function activeUsageFilters(filters: UsageFilters): ActiveUsageFilter[] {
  const active: ActiveUsageFilter[] = [];
  for (const dimension of DIMENSION_ORDER) {
    for (const direction of ['include', 'exclude'] as const) {
      for (const value of filterValuesFor(filters, dimension, direction)) {
        active.push({ dimension, direction, value });
      }
    }
  }
  return active;
}

/** Adds one value without duplicates; returns the same object when it is already active. */
// eslint-disable-next-line max-params -- filter updates consistently take the state, dimension, direction and value
export function addUsageFilter(
  filters: UsageFilters,
  dimension: UsageDimension,
  direction: UsageFilterDirection,
  value: string
): UsageFilters {
  const key = filterKeyFor(dimension, direction);
  const existing = filters[key];
  if (existing.includes(value)) {
    return filters;
  }
  const next: UsageFilters = {
    ...filters,
    [key]: [...existing, value],
  };
  return next;
}

// eslint-disable-next-line max-params -- filter updates consistently take the state, dimension, direction and value
export function removeUsageFilter(
  filters: UsageFilters,
  dimension: UsageDimension,
  direction: UsageFilterDirection,
  value: string
): UsageFilters {
  const key = filterKeyFor(dimension, direction);
  const existing = filters[key];
  if (!existing.includes(value)) {
    return filters;
  }
  const next: UsageFilters = {
    ...filters,
    [key]: existing.filter(item => item !== value),
  };
  return next;
}

export function clearUsageFilters(): UsageFilters {
  return {
    features: [],
    excludedFeatures: [],
    models: [],
    excludedModels: [],
    modes: [],
    excludedModes: [],
    userIds: [],
    excludedUserIds: [],
    inferenceProviders: [],
    excludedInferenceProviders: [],
    projects: [],
    excludedProjects: [],
  };
}

/**
 * Drops the user-dimension filters, which only apply inside one org-wide scope;
 * returns the same object when there is nothing to drop.
 */
export function clearUsageUserFilters(filters: UsageFilters): UsageFilters {
  if (filters.userIds.length === 0 && filters.excludedUserIds.length === 0) {
    return filters;
  }
  return { ...filters, userIds: [], excludedUserIds: [] };
}

const DIMENSION_LABEL_KEYS = {
  feature: 'usage.filters.dimensions.feature',
  model: 'common.model',
  mode: 'todos.listSettings.mode',
  user: 'agentChat.messageDetails.roleUser',
  inferenceProvider: 'agentChat.contextUsage.provider',
  project: 'agentChat.sessionFilter.project',
} as const satisfies Record<UsageDimension, string>;

/**
 * Resolves active and suggested user ids to the member's email or name.
 * Existing keys are reused so English copy is not duplicated across catalogs.
 */
export function usageDimensionLabelKey(dimension: UsageDimension): string {
  return DIMENSION_LABEL_KEYS[dimension];
}

/** The label of a filter value: a member for a user id, a name for a provider, else the value. */
export function usageFilterValueLabel(
  dimension: UsageDimension,
  value: string,
  userLabel: (userId: string) => string
): string {
  if (dimension === 'user') {
    return userLabel(value);
  }
  return dimension === 'inferenceProvider' ? inferenceProviderName(value) : value;
}

export function usageDirectionLabelKey(direction: UsageFilterDirection): string {
  return direction === 'include' ? 'agentChat.partDetail.field.include' : 'usage.filters.exclude';
}

type UsageMemberLabelRecord = {
  id?: string | null;
  email?: string | null;
  name?: string | null;
  status?: string | null;
};

/** Id -> member label map; unresolved ids stay absent so callers fall back to the raw id. */
export function buildUsageUserLabelMap(
  members: readonly UsageMemberLabelRecord[] | undefined
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  for (const member of members ?? []) {
    if (member.id && member.status !== 'invited') {
      const email = member.email?.trim();
      const label = email !== undefined && email !== '' ? email : member.name?.trim();
      if (label) {
        labels.set(member.id, label);
      }
    }
  }
  return labels;
}

/** One suggestion with its resolved label pre-folded for search. */
export type UsageSuggestionIndexRow = {
  key: string;
  label: string;
  foldedLabel: string;
  foldedKey: string;
};

/**
 * Resolves labels and folds each searchable field once per suggestion. A label
 * that is the raw key reuses the key's folded form instead of folding twice.
 */
export function buildUsageSuggestionIndex(
  keys: readonly string[],
  dimension: UsageDimension,
  userLabel: (userId: string) => string
): UsageSuggestionIndexRow[] {
  const rows: UsageSuggestionIndexRow[] = [];
  for (const key of keys) {
    if (key.length > 0) {
      const label = usageFilterValueLabel(dimension, key, userLabel);
      const foldedKey = foldForSearch(key);
      const foldedLabel = label === key ? foldedKey : foldForSearch(label);
      rows.push({ key, label, foldedLabel, foldedKey });
    }
  }
  return rows;
}

/** Matches pre-folded suggestion rows against an already-folded search query. */
export function filterUsageSuggestions(
  rows: UsageSuggestionIndexRow[],
  foldedSearch: string
): UsageSuggestionIndexRow[] {
  if (foldedSearch === '') {
    return rows;
  }
  return rows.filter(
    row => row.foldedLabel.includes(foldedSearch) || row.foldedKey.includes(foldedSearch)
  );
}
