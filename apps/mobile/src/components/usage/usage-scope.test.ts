/* eslint-disable max-lines -- personal, organization, query-input and breakdown-token scope contracts share one suite */
import { describe, expect, it } from 'vitest';

import {
  isOrgWideUsageScope,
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
  resolvePersonalScopeSelection,
  scopeIncludesUserDimension,
  singleOrgIdForUserLabels,
  type UsageScope,
  usageScopeCoverageInput,
  type UsageScopeOrganization,
  usageScopeQueryInput,
} from './usage-scope';

const ORGANIZATIONS: readonly UsageScopeOrganization[] = [
  { organizationId: 'org-1', organizationName: 'Acme' },
  { organizationId: 'org-2', organizationName: 'Beta' },
];

const CHILDREN: readonly UsageScopeOrganization[] = [
  { organizationId: 'org-child-1', organizationName: 'Child One' },
  { organizationId: 'org-child-2', organizationName: 'Child Two' },
];

const ADMIN_OPTIONS = {
  pageOrganizationId: 'org-1',
  pageOrganizationName: 'Acme',
  children: CHILDREN,
  isOrgAdmin: true,
} as const;

const MEMBER_OPTIONS = { ...ADMIN_OPTIONS, isOrgAdmin: false } as const;

describe('personal scope selection', () => {
  it('offers no choices without direct memberships and clamps to personal-only', () => {
    expect(personalScopeChoices([])).toEqual([]);
    expect(resolvePersonalScopeSelection(PERSONAL_VIEW_ALL_USAGE, [])).toBe(
      PERSONAL_VIEW_PERSONAL_ONLY
    );
    expect(resolvePersonalScopeSelection('org-1', [])).toBe(PERSONAL_VIEW_PERSONAL_ONLY);
    expect(personalUsageScopeForSelection('org-1', [])).toEqual({ kind: 'personal' });
  });

  it('offers personal, each direct membership, then all usage', () => {
    expect(personalScopeChoices(ORGANIZATIONS)).toEqual([
      { value: PERSONAL_VIEW_PERSONAL_ONLY },
      { value: 'org-1', organizationName: 'Acme' },
      { value: 'org-2', organizationName: 'Beta' },
      { value: PERSONAL_VIEW_ALL_USAGE },
    ]);
  });

  it('resolves personal, membership, all-usage and removed selections', () => {
    expect(resolvePersonalScopeSelection(PERSONAL_VIEW_PERSONAL_ONLY, ORGANIZATIONS)).toBe(
      PERSONAL_VIEW_PERSONAL_ONLY
    );
    expect(resolvePersonalScopeSelection('org-2', ORGANIZATIONS)).toBe('org-2');
    expect(resolvePersonalScopeSelection('org-removed', ORGANIZATIONS)).toBe(
      PERSONAL_VIEW_PERSONAL_ONLY
    );
    expect(resolvePersonalScopeSelection(PERSONAL_VIEW_ALL_USAGE, ORGANIZATIONS)).toBe(
      PERSONAL_VIEW_ALL_USAGE
    );

    expect(personalUsageScopeForSelection(PERSONAL_VIEW_PERSONAL_ONLY, ORGANIZATIONS)).toEqual({
      kind: 'personal',
    });
    expect(personalUsageScopeForSelection('org-2', ORGANIZATIONS)).toEqual({
      kind: 'personal',
      includeOrgs: true,
      organizationId: 'org-2',
    });
    expect(personalUsageScopeForSelection(PERSONAL_VIEW_ALL_USAGE, ORGANIZATIONS)).toEqual({
      kind: 'personal',
      includeOrgs: true,
    });
  });
});

describe('organization scope selection', () => {
  it('returns no expanded options for non-admins', () => {
    const options = orgScopeOptions(MEMBER_OPTIONS);
    expect(options).toEqual([{ value: ORG_SCOPE_SELF }]);
    expect(options).not.toContainEqual({ value: ORG_SCOPE_ALL_ORGS });
    expect(
      options.some(option => CHILDREN.some(child => child.organizationId === option.value))
    ).toBe(false);
  });

  it('clamps non-admin requests for all organizations or a child to self', () => {
    expect(resolveOrgUsageScope(ORG_SCOPE_ALL_ORGS, MEMBER_OPTIONS)).toBe(ORG_SCOPE_SELF);
    expect(resolveOrgUsageScope('org-child-1', MEMBER_OPTIONS)).toBe(ORG_SCOPE_SELF);
    expect(resolveOrgUsageScope('org-1', MEMBER_OPTIONS)).toBe(ORG_SCOPE_SELF);
    expect(resolveOrgUsageScope(undefined, MEMBER_OPTIONS)).toBe(ORG_SCOPE_SELF);
  });

  it('clamps unknown admin selections to the page organization', () => {
    expect(resolveOrgUsageScope(undefined, ADMIN_OPTIONS)).toBe('org-1');
    expect(resolveOrgUsageScope('org-unknown', ADMIN_OPTIONS)).toBe('org-1');
    expect(resolveOrgUsageScope('org-child-1', ADMIN_OPTIONS)).toBe('org-child-1');
    expect(resolveOrgUsageScope(ORG_SCOPE_ALL_ORGS, ADMIN_OPTIONS)).toBe(ORG_SCOPE_ALL_ORGS);
    expect(resolveOrgUsageScope(ORG_SCOPE_ALL_ORGS, { ...ADMIN_OPTIONS, children: [] })).toBe(
      'org-1'
    );
  });

  it('lists expanded options for admins with children before children', () => {
    expect(orgScopeOptions(ADMIN_OPTIONS)).toEqual([
      { value: ORG_SCOPE_SELF },
      { value: ORG_SCOPE_ALL_ORGS },
      { value: 'org-1', organizationName: 'Acme' },
      { value: 'org-child-1', organizationName: 'Child One' },
      { value: 'org-child-2', organizationName: 'Child Two' },
    ]);
    expect(orgScopeOptions({ ...ADMIN_OPTIONS, children: [] })).toEqual([
      { value: ORG_SCOPE_SELF },
      { value: 'org-1', organizationName: 'Acme' },
    ]);
  });

  it('builds organization and all-organizations scopes from the clamped selection', () => {
    expect(orgUsageScopeForSelection(ORG_SCOPE_SELF, ADMIN_OPTIONS)).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: false,
    });
    expect(orgUsageScopeForSelection(undefined, ADMIN_OPTIONS)).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: true,
    });
    expect(orgUsageScopeForSelection('org-child-2', ADMIN_OPTIONS)).toEqual({
      kind: 'organization',
      organizationId: 'org-child-2',
      orgWide: true,
    });
    expect(orgUsageScopeForSelection(ORG_SCOPE_ALL_ORGS, ADMIN_OPTIONS)).toEqual({
      kind: 'all-organizations',
      organizationIds: ['org-1', 'org-child-1', 'org-child-2'],
    });
    expect(orgUsageScopeForSelection(ORG_SCOPE_ALL_ORGS, MEMBER_OPTIONS)).toEqual({
      kind: 'organization',
      organizationId: 'org-1',
      orgWide: false,
    });
  });
});

describe('usageScopeQueryInput', () => {
  it('maps personal-only, all usage and a direct membership', () => {
    expect(usageScopeQueryInput({ kind: 'personal' })).toEqual({
      personalScope: 'personal-only',
      viewAs: 'self',
    });
    expect(usageScopeQueryInput({ kind: 'personal', includeOrgs: true })).toEqual({
      personalScope: 'include-orgs',
      viewAs: 'self',
    });
    expect(
      usageScopeQueryInput({ kind: 'personal', includeOrgs: true, organizationId: 'org-2' })
    ).toEqual({
      organizationId: 'org-2',
      personalScope: 'include-orgs',
      viewAs: 'self',
    });
  });

  it('maps organization self, organization wide and all organizations', () => {
    expect(
      usageScopeQueryInput({ kind: 'organization', organizationId: 'org-1', orgWide: false })
    ).toEqual({
      organizationId: 'org-1',
      personalScope: 'include-orgs',
      viewAs: 'self',
    });
    expect(
      usageScopeQueryInput({ kind: 'organization', organizationId: 'org-1', orgWide: true })
    ).toEqual({
      organizationId: 'org-1',
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
    });
    const allOrganizations = usageScopeQueryInput({
      kind: 'all-organizations',
      organizationIds: ['org-2', 'org-1', 'org-child-1'],
    });
    expect(allOrganizations).toEqual({
      organizationIds: ['org-2', 'org-1', 'org-child-1'],
      personalScope: 'include-orgs',
      viewAs: 'org-wide',
    });
    expect(allOrganizations).not.toHaveProperty('organizationId');
  });

  it('produces different inputs for each scope switch', () => {
    const scopes: UsageScope[] = [
      { kind: 'personal' },
      { kind: 'personal', includeOrgs: true, organizationId: 'org-1' },
      { kind: 'personal', includeOrgs: true },
      { kind: 'organization', organizationId: 'org-1', orgWide: true },
      { kind: 'all-organizations', organizationIds: ['org-1', 'org-child-1'] },
    ];
    expect(scopes.map(scope => usageScopeQueryInput(scope))).toEqual([
      { personalScope: 'personal-only', viewAs: 'self' },
      { organizationId: 'org-1', personalScope: 'include-orgs', viewAs: 'self' },
      { personalScope: 'include-orgs', viewAs: 'self' },
      { organizationId: 'org-1', personalScope: 'include-orgs', viewAs: 'org-wide' },
      {
        organizationIds: ['org-1', 'org-child-1'],
        personalScope: 'include-orgs',
        viewAs: 'org-wide',
      },
    ]);
  });
});

describe('usageScopeCoverageInput', () => {
  it('maps each scope without mixing organizationIds and organizationId', () => {
    expect(usageScopeCoverageInput({ kind: 'personal' })).toBeUndefined();
    expect(usageScopeCoverageInput({ kind: 'personal', includeOrgs: true })).toBeUndefined();
    expect(
      usageScopeCoverageInput({ kind: 'personal', includeOrgs: true, organizationId: 'org-2' })
    ).toEqual({ organizationId: 'org-2' });
    expect(
      usageScopeCoverageInput({ kind: 'organization', organizationId: 'org-1', orgWide: true })
    ).toEqual({ organizationId: 'org-1' });
    const allOrganizations = usageScopeCoverageInput({
      kind: 'all-organizations',
      organizationIds: ['org-1', 'org-child-1'],
    });
    expect(allOrganizations).toEqual({ organizationIds: ['org-1', 'org-child-1'] });
    expect(allOrganizations).not.toHaveProperty('organizationId');
  });
});

describe('scope dimension and label helpers', () => {
  it('enables user filtering only for a single organization-wide scope', () => {
    expect(scopeIncludesUserDimension({ kind: 'personal' })).toBe(false);
    expect(
      scopeIncludesUserDimension({ kind: 'personal', includeOrgs: true, organizationId: 'org-1' })
    ).toBe(false);
    expect(
      scopeIncludesUserDimension({ kind: 'organization', organizationId: 'org-1', orgWide: false })
    ).toBe(false);
    expect(
      scopeIncludesUserDimension({ kind: 'organization', organizationId: 'org-1', orgWide: true })
    ).toBe(true);
    expect(
      scopeIncludesUserDimension({
        kind: 'all-organizations',
        organizationIds: ['org-1', 'org-child-1'],
      })
    ).toBe(false);
  });

  it('treats single org-wide and all-organizations scopes as org-wide', () => {
    expect(isOrgWideUsageScope({ kind: 'personal' })).toBe(false);
    expect(isOrgWideUsageScope({ kind: 'personal', includeOrgs: true })).toBe(false);
    expect(
      isOrgWideUsageScope({
        kind: 'personal',
        includeOrgs: true,
        organizationId: 'org-1',
      })
    ).toBe(false);
    expect(
      isOrgWideUsageScope({ kind: 'organization', organizationId: 'org-1', orgWide: false })
    ).toBe(false);
    expect(
      isOrgWideUsageScope({ kind: 'organization', organizationId: 'org-1', orgWide: true })
    ).toBe(true);
    expect(
      isOrgWideUsageScope({
        kind: 'all-organizations',
        organizationIds: ['org-1', 'org-child-1'],
      })
    ).toBe(true);
  });

  it('resolves member labels from one org only and disables all-organizations lookups', () => {
    expect(singleOrgIdForUserLabels({ kind: 'personal' })).toBeNull();
    expect(
      singleOrgIdForUserLabels({ kind: 'personal', includeOrgs: true, organizationId: 'org-1' })
    ).toBeNull();
    expect(
      singleOrgIdForUserLabels({ kind: 'organization', organizationId: 'org-1', orgWide: false })
    ).toBeNull();
    expect(
      singleOrgIdForUserLabels({ kind: 'organization', organizationId: 'org-1', orgWide: true })
    ).toBe('org-1');
    expect(
      singleOrgIdForUserLabels({
        kind: 'all-organizations',
        organizationIds: ['org-1', 'org-child-1'],
      })
    ).toBeNull();
  });
});

describe('breakdown scope tokens', () => {
  it('keeps the default personal and page-organization scopes off the URL', () => {
    expect(personalSelectionToken({ kind: 'personal' })).toBeUndefined();
    expect(
      orgSelectionToken({ kind: 'organization', organizationId: 'org-1', orgWide: true }, 'org-1')
    ).toBeUndefined();
  });

  it('encodes non-default personal and organization selections', () => {
    expect(personalSelectionToken({ kind: 'personal', includeOrgs: true })).toBe(
      PERSONAL_VIEW_ALL_USAGE
    );
    expect(
      personalSelectionToken({
        kind: 'personal',
        includeOrgs: true,
        organizationId: 'org-2',
      })
    ).toBe('org-2');
    expect(
      orgSelectionToken({ kind: 'organization', organizationId: 'org-1', orgWide: false }, 'org-1')
    ).toBe(ORG_SCOPE_SELF);
    expect(
      orgSelectionToken(
        { kind: 'organization', organizationId: 'org-child-1', orgWide: true },
        'org-1'
      )
    ).toBe('org-child-1');
    expect(
      orgSelectionToken(
        { kind: 'all-organizations', organizationIds: ['org-1', 'org-child-1'] },
        'org-1'
      )
    ).toBe(ORG_SCOPE_ALL_ORGS);
  });
});
