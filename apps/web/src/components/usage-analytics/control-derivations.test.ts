import { orgScopeLabelFor, resolvePersonalView } from './control-derivations';
import {
  ORG_SCOPE_ALL_ORGS,
  ORG_SCOPE_SELF,
  PERSONAL_VIEW_ALL_USAGE,
  PERSONAL_VIEW_PERSONAL_ONLY,
} from './dashboard-state';

describe('control-derivations', () => {
  const orgs = [{ organizationId: 'org-1', organizationName: 'Acme' }];

  it('clamps unknown personalView organization ids to personal-only', () => {
    expect(resolvePersonalView(PERSONAL_VIEW_PERSONAL_ONLY, orgs)).toBe(
      PERSONAL_VIEW_PERSONAL_ONLY
    );
    expect(resolvePersonalView(PERSONAL_VIEW_ALL_USAGE, orgs)).toBe(PERSONAL_VIEW_ALL_USAGE);
    expect(resolvePersonalView('org-1', orgs)).toBe('org-1');
    expect(resolvePersonalView('stale-org-id', orgs)).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
  });

  it('clamps all-usage and org ids to personal-only without organizations', () => {
    expect(resolvePersonalView(PERSONAL_VIEW_ALL_USAGE, [])).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
    expect(resolvePersonalView('org-1', [])).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
    expect(resolvePersonalView(PERSONAL_VIEW_PERSONAL_ONLY, [])).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
  });

  it('never labels an unresolved child organization scope as the parent organization', () => {
    const base = {
      pageOrganizationId: 'parent-1',
      pageOrganizationName: 'Parent Corp',
      childOrganizations: [{ organizationId: 'child-1', organizationName: 'Child Lab' }],
    };
    expect(orgScopeLabelFor({ ...base, orgScope: ORG_SCOPE_SELF })).toBe('My Usage');
    expect(orgScopeLabelFor({ ...base, orgScope: ORG_SCOPE_ALL_ORGS })).toBe('All Organizations');
    expect(orgScopeLabelFor({ ...base, orgScope: 'parent-1' })).toBe('Parent Corp');
    expect(orgScopeLabelFor({ ...base, orgScope: 'child-1' })).toBe('Child Lab');
    expect(orgScopeLabelFor({ ...base, orgScope: 'missing-child' })).toBe('Organization');
  });
});
