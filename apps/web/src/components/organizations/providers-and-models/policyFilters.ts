export type ProviderPolicyFilter = 'all' | 'yes' | 'no';
export type RequirementFilter = 'all' | 'openrouter' | 'byok' | 'either' | 'none';

export type PolicyFilters = {
  trains: ProviderPolicyFilter;
  retainsPrompts: ProviderPolicyFilter;
  requirement: RequirementFilter;
};

export const NO_POLICY_FILTERS: PolicyFilters = {
  trains: 'all',
  retainsPrompts: 'all',
  requirement: 'all',
};

export function matchesPolicyFilters(
  row: {
    trains: boolean;
    retainsPrompts: boolean;
    openRouterRequired: boolean;
    byokRequired: boolean;
    hasUnrestrictedRoute: boolean;
  },
  filters: PolicyFilters
): boolean {
  if (filters.trains !== 'all' && row.trains !== (filters.trains === 'yes')) return false;
  if (filters.retainsPrompts !== 'all' && row.retainsPrompts !== (filters.retainsPrompts === 'yes'))
    return false;
  switch (filters.requirement) {
    case 'all':
      return true;
    case 'openrouter':
      return row.openRouterRequired;
    case 'byok':
      return row.byokRequired;
    // Some rows mix routes that need OpenRouter with routes that need a key, and match neither alone.
    case 'either':
      return row.openRouterRequired || row.byokRequired || !row.hasUnrestrictedRoute;
    case 'none':
      return row.hasUnrestrictedRoute;
  }
}
