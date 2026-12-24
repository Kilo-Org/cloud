import type { OrganizationDataRegion } from '@kilocode/db/schema-types';

export type ProviderPolicyFilter = 'all' | 'yes' | 'no';
export type RequirementFilter = 'all' | 'openrouter' | 'byok' | 'either' | 'none';
export type RegionFilter = 'all' | OrganizationDataRegion | `not-${OrganizationDataRegion}`;

export type PolicyFilters = {
  trains: ProviderPolicyFilter;
  retainsPrompts: ProviderPolicyFilter;
  requirement: RequirementFilter;
  /** Only model rows have regions. */
  region: RegionFilter;
};

export const NO_POLICY_FILTERS: PolicyFilters = {
  trains: 'all',
  retainsPrompts: 'all',
  requirement: 'all',
  region: 'all',
};

type Requirements = {
  openRouterRequired: boolean;
  byokRequired: boolean;
  hasUnrestrictedRoute: boolean;
};

/**
 * Unknown values are `undefined` and match only `all`. Bulk actions apply to the filtered rows, so
 * a filter must not select rows on missing data.
 */
export function matchesPolicyFilters(
  row: {
    trains: boolean | undefined;
    retainsPrompts: boolean | undefined;
    requirements: Requirements | undefined;
    inferenceRegions: readonly OrganizationDataRegion[] | undefined;
  },
  filters: PolicyFilters
): boolean {
  return (
    matchesPolicy(row.trains, filters.trains) &&
    matchesPolicy(row.retainsPrompts, filters.retainsPrompts) &&
    matchesRequirement(row.requirements, filters.requirement) &&
    matchesRegion(row.inferenceRegions, filters.region)
  );
}

function matchesPolicy(value: boolean | undefined, filter: ProviderPolicyFilter): boolean {
  return filter === 'all' || value === (filter === 'yes');
}

function matchesRegion(
  regions: readonly OrganizationDataRegion[] | undefined,
  filter: RegionFilter
): boolean {
  if (filter === 'all') return true;
  if (!regions) return false;
  return filter.startsWith('not-')
    ? !regions.some(region => filter === `not-${region}`)
    : regions.some(region => filter === region);
}

function matchesRequirement(
  requirements: Requirements | undefined,
  filter: RequirementFilter
): boolean {
  if (filter === 'all') return true;
  if (!requirements) return false;
  switch (filter) {
    case 'openrouter':
      return requirements.openRouterRequired;
    case 'byok':
      return requirements.byokRequired;
    // Some rows mix routes that need OpenRouter with routes that need a key, and match neither alone.
    case 'either':
      return !requirements.hasUnrestrictedRoute;
    case 'none':
      return requirements.hasUnrestrictedRoute;
  }
}
