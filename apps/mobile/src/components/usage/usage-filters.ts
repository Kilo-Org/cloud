import { inferenceProviderName } from '@kilocode/app-shared/inference-provider-names';
import {
  createEmptyUsageFilters,
  pickUsageFiltersInput,
  type UsageFilters as SharedUsageFilters,
  USAGE_DIMENSION_FILTER_FIELDS,
  USAGE_FILTER_KEYS,
  USAGE_UI_DIMENSIONS,
  type UsageFilterDirection,
  usageFilterKeyFor,
  type UsageUiDimension,
} from '@kilocode/app-shared/utils';

import { scopeIncludesUserDimension, type UsageScope } from './usage-scope';

import { foldForSearch } from '../../i18n/fold-for-search';

export type { UsageFilterDirection };

/**
 * Legacy gateway-provider filters kept from routes saved before the Provider
 * dimension switched to the serving inference provider. They stay distinct
 * from `inferenceProviders` because the two dimensions match different
 * providers: a request can relay through one gateway and be served by another.
 */
type LegacyGatewayProviderFilters = {
  providers?: string[];
  excludedProviders?: string[];
};

export type UsageFilters = SharedUsageFilters & LegacyGatewayProviderFilters;

/**
 * The dimensions the usage analytics dashboard can filter by. User filtering is
 * only meaningful for a single organization-wide reader; `dimensionsForScope`
 * keeps it out of personal, self and multi-organization views.
 */
export type UsageDimension = UsageUiDimension;

/** A legacy route's gateway-provider filter dimension, shown so it can be removed. */
export type LegacyGatewayProviderDimension = 'provider';

export type ActiveUsageDimension = UsageDimension | LegacyGatewayProviderDimension;

export { EMPTY_USAGE_FILTERS } from '@kilocode/app-shared/utils';

const PERSONAL_DIMENSIONS: readonly UsageDimension[] = USAGE_UI_DIMENSIONS.filter(
  dimension => dimension !== 'user'
);

const ORG_WIDE_DIMENSIONS: readonly UsageDimension[] = USAGE_UI_DIMENSIONS;

export type ActiveUsageFilter = {
  dimension: ActiveUsageDimension;
  direction: UsageFilterDirection;
  value: string;
};

/** Whether the scope may filter by the user dimension at all. */
export function dimensionsForScope(scope: UsageScope): readonly UsageDimension[] {
  return scopeIncludesUserDimension(scope) ? ORG_WIDE_DIMENSIONS : PERSONAL_DIMENSIONS;
}

/** Stable identity of a usage scope, for resetting UI state that belongs to it. */
export function usageScopeKey(scope: UsageScope): string {
  if (scope.kind === 'personal') {
    if (scope.organizationId !== undefined) {
      return `personal:org:${scope.organizationId}`;
    }
    return scope.includeOrgs === true ? 'personal:all-usage' : 'personal';
  }
  if (scope.kind === 'all-organizations') {
    return `all-organizations:${[...scope.organizationIds].sort().join(',')}`;
  }
  return `organization:${scope.organizationId}:${scope.orgWide ? 'all' : 'self'}`;
}

/** The filter lists the server accepts for the active dimension filters. */
export function filterValuesFor(
  filters: UsageFilters,
  dimension: UsageDimension,
  direction: UsageFilterDirection
): readonly string[] {
  return filters[usageFilterKeyFor(dimension, direction)];
}

/** The tRPC input fragment for the active filters, omitting empty lists. */
export function toUsageAnalyticsFilterInput(filters: UsageFilters) {
  const input: ReturnType<typeof pickUsageFiltersInput> & LegacyGatewayProviderFilters =
    pickUsageFiltersInput(filters);
  if (filters.providers !== undefined && filters.providers.length > 0) {
    input.providers = filters.providers;
  }
  if (filters.excludedProviders !== undefined && filters.excludedProviders.length > 0) {
    input.excludedProviders = filters.excludedProviders;
  }
  return input;
}

export function hasActiveUsageFilters(filters: UsageFilters): boolean {
  return (
    USAGE_FILTER_KEYS.some(key => filters[key].length > 0) ||
    (filters.providers?.length ?? 0) > 0 ||
    (filters.excludedProviders?.length ?? 0) > 0
  );
}

/** Every active filter in stable order, for the active chip row. */
export function activeUsageFilters(filters: UsageFilters): ActiveUsageFilter[] {
  const active: ActiveUsageFilter[] = [];
  for (const dimension of USAGE_UI_DIMENSIONS) {
    if (dimension === 'inferenceProvider') {
      for (const direction of ['include', 'exclude'] as const) {
        const values = filters[USAGE_DIMENSION_FILTER_FIELDS.provider[direction]] ?? [];
        for (const value of values) {
          active.push({ dimension: 'provider', direction, value });
        }
      }
    }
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
  const key = usageFilterKeyFor(dimension, direction);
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

function filterKeyForActiveDimension(
  dimension: ActiveUsageDimension,
  direction: UsageFilterDirection
): keyof UsageFilters {
  return dimension === 'provider'
    ? USAGE_DIMENSION_FILTER_FIELDS.provider[direction]
    : usageFilterKeyFor(dimension, direction);
}

// eslint-disable-next-line max-params -- filter updates consistently take the state, dimension, direction and value
export function removeUsageFilter(
  filters: UsageFilters,
  dimension: ActiveUsageDimension,
  direction: UsageFilterDirection,
  value: string
): UsageFilters {
  const key = filterKeyForActiveDimension(dimension, direction);
  const existing = filters[key];
  if (existing === undefined || !existing.includes(value)) {
    return filters;
  }
  const next: UsageFilters = {
    ...filters,
    [key]: existing.filter(item => item !== value),
  };
  return next;
}

export function clearUsageFilters(): UsageFilters {
  return createEmptyUsageFilters();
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
  provider: 'agentChat.contextUsage.provider',
  project: 'agentChat.sessionFilter.project',
} as const satisfies Record<ActiveUsageDimension, string>;

/**
 * Resolves active and suggested user ids to the member's email or name.
 * Existing keys are reused so English copy is not duplicated across catalogs.
 */
export function usageDimensionLabelKey(dimension: ActiveUsageDimension): string {
  return DIMENSION_LABEL_KEYS[dimension];
}

/** The label of a filter value: a member for a user id, a name for a provider, else the value. */
export function usageFilterValueLabel(
  dimension: ActiveUsageDimension,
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
