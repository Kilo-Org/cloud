import { describe, expect, it } from 'vitest';

import { OrganizationMembershipListSchema } from './index';

describe('OrganizationMembershipListSchema', () => {
  it('accepts full server list and sidebar shapes while ignoring extra fields', () => {
    const result = OrganizationMembershipListSchema.safeParse([
      {
        organizationId: 'org-1',
        organizationName: 'Organization One',
        role: 'owner',
        inheritedChildren: [
          {
            organizationId: 'org-1-child',
            organizationName: 'Child Organization',
            role: 'billing_manager',
            seats: { used: 1, total: 5 },
          },
        ],
        seats: { used: 1, total: 5 },
        balance: 100,
        trialStatus: 'trial_active',
      },
    ]);

    expect(result).toEqual({
      success: true,
      data: [
        {
          organizationId: 'org-1',
          inheritedChildren: [{ organizationId: 'org-1-child' }],
        },
      ],
    });
  });

  it('tolerates legacy rows without inheritedChildren or with null', () => {
    expect(
      OrganizationMembershipListSchema.parse([
        { organizationId: 'org-1' },
        { organizationId: 'org-2', inheritedChildren: null },
      ])
    ).toEqual([{ organizationId: 'org-1' }, { organizationId: 'org-2', inheritedChildren: null }]);
  });

  it('accepts an empty inheritedChildren list', () => {
    expect(
      OrganizationMembershipListSchema.parse([{ organizationId: 'org-1', inheritedChildren: [] }])
    ).toEqual([{ organizationId: 'org-1', inheritedChildren: [] }]);
  });

  it('rejects envelopes that are not organization arrays', () => {
    expect(OrganizationMembershipListSchema.safeParse({ organizations: [] }).success).toBe(false);
    expect(OrganizationMembershipListSchema.safeParse(null).success).toBe(false);
  });

  it('rejects entries with a missing or empty organizationId', () => {
    expect(OrganizationMembershipListSchema.safeParse([{}]).success).toBe(false);
    expect(OrganizationMembershipListSchema.safeParse([{ organizationId: '' }]).success).toBe(
      false
    );
  });

  it('rejects an inherited child with a missing or empty organizationId', () => {
    expect(
      OrganizationMembershipListSchema.safeParse([
        { organizationId: 'org-1', inheritedChildren: [{ organizationId: '' }] },
      ]).success
    ).toBe(false);
    expect(
      OrganizationMembershipListSchema.safeParse([
        { organizationId: 'org-1', inheritedChildren: [{}] },
      ]).success
    ).toBe(false);
  });
});
