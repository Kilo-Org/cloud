/**
 * Re-exports the canonical usage-scope contracts from `@kilocode/app-shared/utils`.
 * The picker, the usage hook and the breakdown URL all share these helpers so a
 * selection resolves to the same query inputs and clamps the same way everywhere.
 */

export {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  orgScopeOptions,
  orgSelectionToken,
  orgUsageScopeForSelection,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  personalScopeChoices,
  personalSelectionToken,
  personalUsageScopeForSelection,
  resolveOrgUsageScope,
  type ResolveOrgUsageScopeOptions,
  resolvePersonalScopeSelection,
  scopeIncludesUserDimension,
  type SingleOrganizationUsageScope,
  singleOrgIdForUserLabels,
  type UsageScope,
  usageScopeCoverageInput,
  type UsageScopeOrganization,
  usageScopeQueryInput,
} from '@kilocode/app-shared/utils';
