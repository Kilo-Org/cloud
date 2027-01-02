import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  resolvePersonalScopeSelection,
} from '@kilocode/app-shared/analytics';
import { USAGE_DIMENSIONS, type Dimension } from './types';

export type OrganizationSummary = {
  organizationId: string;
  organizationName: string;
};

/**
 * Personal-scope selector value. Semantically it is one of:
 *   - `'personal-only'` — personal usage only (default)
 *   - `'all-usage'` — personal + all org memberships
 *   - any other string — treated as an organization id
 *
 * This is modeled as plain `string` because a `'personal-only' | 'all-usage' | string`
 * union collapses to `string` in TypeScript and adds no narrowing. Callers
 * should compare against the exported constants first and treat any other
 * value as an org id.
 */
export type PersonalView = string;

/**
 * Clamp a personal-view selection to an option the caller can actually pick.
 * Unknown organization ids (for example from a stale or hand-edited deep link)
 * fall back to personal-only so the selector label and scoped queries match.
 */
export function resolvePersonalView(
  personalView: PersonalView,
  organizations: readonly OrganizationSummary[]
): PersonalView {
  // Web keeps an explicit All Usage deep link even while the organization list
  // is empty; the shared helper clamps it for selectors that offer no choices.
  if (personalView === PERSONAL_VIEW_ALL_USAGE && organizations.length === 0) {
    return personalView;
  }
  return resolvePersonalScopeSelection(personalView, organizations);
}

export function personalViewLabelFor(
  personalView: PersonalView,
  organizations: readonly OrganizationSummary[]
): string {
  const resolved = resolvePersonalView(personalView, organizations);
  if (resolved === PERSONAL_VIEW_PERSONAL_ONLY) return 'Personal';
  if (resolved === PERSONAL_VIEW_ALL_USAGE) return 'All Usage';
  return organizations.find(o => o.organizationId === resolved)?.organizationName ?? 'Organization';
}

export function orgScopeLabelFor({
  orgScope,
  pageOrganizationId,
  pageOrganizationName,
  childOrganizations,
}: {
  orgScope: string;
  pageOrganizationId: string | null;
  pageOrganizationName: string | null;
  childOrganizations: readonly OrganizationSummary[];
}): string {
  const pageOrgLabel = pageOrganizationName ?? 'Organization';
  if (orgScope === ORG_SCOPE_SELF) return 'My Usage';
  if (orgScope === ORG_SCOPE_ALL_ORGS) return 'All Organizations';
  if (orgScope === pageOrganizationId) return pageOrgLabel;
  return (
    childOrganizations.find(o => o.organizationId === orgScope)?.organizationName ?? 'Organization'
  );
}

export function deriveUsageScopeControls({
  context,
  personalView,
  organizations,
  orgScope,
  pageOrganizationId,
  pageOrganizationName,
  childOrganizations,
  canViewAllOrgUsers,
}: {
  context: 'personal' | 'organization';
  personalView: PersonalView;
  organizations: readonly OrganizationSummary[];
  orgScope: string;
  pageOrganizationId: string | null;
  pageOrganizationName: string | null;
  childOrganizations: readonly OrganizationSummary[];
  canViewAllOrgUsers: boolean;
}) {
  const isOrgContext = context === 'organization';
  const showPersonalViewSelector = context === 'personal' && organizations.length > 0;
  // The org-context Scope selector is only rendered on the organization usage
  // page and only when the caller may view org-wide usage.
  const showOrgScopeSelector = isOrgContext && canViewAllOrgUsers && !!pageOrganizationId;
  const pageOrgLabel = pageOrganizationName ?? 'Organization';
  const resolvedPersonalView = resolvePersonalView(personalView, organizations);
  const personalViewLabel = personalViewLabelFor(resolvedPersonalView, organizations);
  const orgScopeLabel = orgScopeLabelFor({
    orgScope,
    pageOrganizationId,
    pageOrganizationName,
    childOrganizations,
  });
  return {
    showPersonalViewSelector,
    showOrgScopeSelector,
    resolvedPersonalView,
    personalViewLabel,
    orgScopeLabel,
    pageOrgLabel,
  };
}

const DIMENSION_OPTIONS_WITHOUT_USER: readonly Dimension[] = USAGE_DIMENSIONS.filter(
  dimension => dimension !== 'user'
);
const DIMENSION_OPTIONS_WITH_USER: readonly Dimension[] = USAGE_DIMENSIONS;
const GROUP_BY_BASE_OPTIONS: readonly (Dimension | 'none')[] = [
  'none',
  ...DIMENSION_OPTIONS_WITHOUT_USER,
];
const GROUP_BY_OPTIONS_WITH_USER: readonly (Dimension | 'none')[] = [
  ...GROUP_BY_BASE_OPTIONS,
  'user',
];

export function dimensionOptionsFor(canFilterByUser: boolean): readonly Dimension[] {
  return canFilterByUser ? DIMENSION_OPTIONS_WITH_USER : DIMENSION_OPTIONS_WITHOUT_USER;
}

export function groupByOptionsFor(canGroupByUser: boolean): readonly (Dimension | 'none')[] {
  return canGroupByUser ? GROUP_BY_OPTIONS_WITH_USER : GROUP_BY_BASE_OPTIONS;
}
