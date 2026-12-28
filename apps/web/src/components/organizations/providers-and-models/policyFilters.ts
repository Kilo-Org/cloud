import type { OrganizationDataRegion } from '@kilocode/db/schema-types';
import { matchesHeadquarters } from './ProviderCountry';

export type ProviderPolicyFilter = 'all' | 'yes' | 'no';
export type RequirementFilter = 'all' | 'openrouter' | 'byok' | 'either' | 'none';
export type RegionFilter = 'all' | OrganizationDataRegion | `not-${OrganizationDataRegion}`;

export type PolicyFilters = {
  noTraining: ProviderPolicyFilter;
  zdr: ProviderPolicyFilter;
  requirement: RequirementFilter;
  /** Only model rows have regions. */
  region: RegionFilter;
};

export const NO_POLICY_FILTERS: PolicyFilters = {
  noTraining: 'all',
  zdr: 'all',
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
    noTraining: boolean | undefined;
    zdr: boolean | undefined;
    requirements: Requirements | undefined;
    inferenceRegions: readonly OrganizationDataRegion[] | undefined;
  },
  filters: PolicyFilters
): boolean {
  return (
    matchesPolicy(row.noTraining, filters.noTraining) &&
    matchesPolicy(row.zdr, filters.zdr) &&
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

type ModelFilterRow = {
  modelId: string;
  modelName: string;
  providerSlugs: readonly string[];
};

export function filterModelRows<T extends ModelFilterRow>(
  rows: readonly T[],
  options: {
    search: string;
    selectedOnly: boolean;
    isSelected: (row: T) => boolean;
    matchesPolicy?: (row: T) => boolean;
  }
): T[] {
  const search = options.search.trim().toLowerCase();
  return rows.filter(row => {
    if (options.selectedOnly && !options.isSelected(row)) return false;
    if (options.matchesPolicy && !options.matchesPolicy(row)) return false;
    return (
      !search ||
      row.modelName.toLowerCase().includes(search) ||
      row.modelId.toLowerCase().includes(search) ||
      row.providerSlugs.some(slug => slug.toLowerCase().includes(search))
    );
  });
}

type ProviderFilterRow = {
  providerSlug: string;
  providerDisplayName: string;
  noTraining: boolean;
  zdr: boolean;
  headquarters?: string;
  byokOnly?: boolean;
  allModelsByokOnly?: boolean;
  openRouterRequired?: boolean;
  hasUnrestrictedRoute?: boolean;
};

export function filterProviderRows<T extends ProviderFilterRow>(
  rows: readonly T[],
  options: {
    search: string;
    filters: PolicyFilters;
    headquarters: readonly string[];
    selectedOnly: boolean;
    isSelected: (row: T) => boolean;
    hasByokRules: boolean;
    showOpenRouterRequired: boolean;
  }
): T[] {
  const search = options.search.trim().toLowerCase();
  return rows.filter(row => {
    if (options.selectedOnly && !options.isSelected(row)) return false;
    if (
      !matchesPolicyFilters(
        {
          noTraining: row.noTraining,
          zdr: row.zdr,
          inferenceRegions: undefined,
          requirements: options.hasByokRules
            ? {
                openRouterRequired:
                  options.showOpenRouterRequired && row.openRouterRequired === true,
                byokRequired: row.byokOnly === true || row.allModelsByokOnly === true,
                hasUnrestrictedRoute: row.hasUnrestrictedRoute === true,
              }
            : undefined,
        },
        options.filters
      )
    )
      return false;
    if (!matchesHeadquarters(row, options.headquarters)) return false;
    return (
      !search ||
      row.providerDisplayName.toLowerCase().includes(search) ||
      row.providerSlug.toLowerCase().includes(search)
    );
  });
}
