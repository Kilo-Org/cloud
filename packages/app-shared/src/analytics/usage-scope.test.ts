import { describe, expect, it } from 'vitest';

import {
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
  resolveOrgUsageScope,
  resolvePersonalScopeSelection,
  scopeIncludesUserDimension,
  singleOrgIdForUserLabels,
} from './usage-scope';

const ORGANIZATIONS = [{ organizationId: 'org-1', organizationName: 'Acme' }];

describe('shared usage-scope contracts', () => {
  it('clamps all-usage to personal-only when there are no organization memberships', () => {
    expect(resolvePersonalScopeSelection(PERSONAL_VIEW_ALL_USAGE, [])).toBe(
      PERSONAL_VIEW_PERSONAL_ONLY
    );
    expect(resolvePersonalScopeSelection(PERSONAL_VIEW_ALL_USAGE, ORGANIZATIONS)).toBe(
      PERSONAL_VIEW_ALL_USAGE
    );
  });

  it('keeps non-admin org selections on self while admins may select expanded scopes', () => {
    const base = { pageOrganizationId: 'org-1', children: [], isOrgAdmin: false };
    expect(resolveOrgUsageScope('all-orgs', base)).toBe(ORG_SCOPE_SELF);
    expect(resolveOrgUsageScope('org-1', { ...base, isOrgAdmin: true })).toBe('org-1');
  });

  it('enables the user dimension and label lookup only for a single org-wide scope', () => {
    const orgWide = { kind: 'organization' as const, organizationId: 'org-1', orgWide: true };
    const orgSelf = { ...orgWide, orgWide: false };
    expect(scopeIncludesUserDimension(orgWide)).toBe(true);
    expect(scopeIncludesUserDimension(orgSelf)).toBe(false);
    expect(singleOrgIdForUserLabels(orgWide)).toBe('org-1');
    expect(singleOrgIdForUserLabels(orgSelf)).toBeNull();
  });
});
