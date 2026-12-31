/**
 * Re-exports the canonical usage-scope contracts from `@kilocode/app-shared/utils`.
 * The picker, the usage hook and the breakdown URL all share these helpers so a
 * selection resolves to the same query inputs and clamps the same way everywhere.
 */

export {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  orgScopeOptions,
  orgSelectionToken,
  orgUsageScopeForSelection,
  personalScopeChoices,
  personalSelectionToken,
  personalUsageScopeForSelection,
  resolveOrgUsageScope,
  resolvePersonalScopeSelection,
  scopeIncludesUserDimension,
  singleOrgIdForUserLabels,
  usageScopeCoverageInput,
  usageScopeQueryInput,
  type AllOrganizationsUsageScope,
  type OrganizationUsageScope,
  type PersonalUsageScope,
  type ResolveOrgUsageScopeOptions,
  type SingleOrganizationUsageScope,
  type UsageScope,
  type UsageScopeChoice,
  type UsageScopeCoverageInput,
  type UsageScopeOrganization,
  type UsageScopeQueryInput,
} from '@kilocode/app-shared/utils';
