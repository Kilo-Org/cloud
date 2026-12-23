export type ProviderPolicyFilter = 'all' | 'yes' | 'no';
export type RequirementFilter = 'all' | 'openrouter' | 'byok' | 'none';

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
    case 'none':
      return !row.openRouterRequired && !row.byokRequired;
  }
}
