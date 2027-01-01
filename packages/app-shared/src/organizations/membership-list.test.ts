import { describe, expect, it } from 'vitest';

import {
  organizationMembershipEntrySchema,
  organizationMembershipListSchema,
} from './membership-list';

describe('organizationMembershipListSchema', () => {
  it('parses entries with inherited children, empty, null, or omitted children', () => {
    const result = organizationMembershipListSchema.safeParse([
      { organizationId: 'org-1', inheritedChildren: [{ organizationId: 'org-1-child' }] },
      { organizationId: 'org-2', inheritedChildren: [] },
      { organizationId: 'org-3', inheritedChildren: null },
      { organizationId: 'org-4' },
    ]);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data[0]?.inheritedChildren).toEqual([{ organizationId: 'org-1-child' }]);
      expect(result.data[3]?.inheritedChildren).toBeUndefined();
    }
  });

  it('keeps extra server fields and tolerates extra child fields', () => {
    const result = organizationMembershipListSchema.safeParse([
      {
        organizationId: 'org-1',
        organizationName: 'Acme',
        role: 'owner',
        inheritedChildren: [{ organizationId: 'org-1-child', organizationName: 'Child' }],
      },
    ]);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data[0]?.inheritedChildren?.[0]).toMatchObject({
        organizationId: 'org-1-child',
      });
    }
  });

  it('rejects empty organization ids on entries and children', () => {
    expect(organizationMembershipEntrySchema.safeParse({ organizationId: '' }).success).toBe(false);
    expect(
      organizationMembershipListSchema.safeParse([
        { organizationId: 'org-1', inheritedChildren: [{ organizationId: '' }] },
      ]).success
    ).toBe(false);
  });

  it('rejects non-array payloads', () => {
    expect(organizationMembershipListSchema.safeParse({ organizations: [] }).success).toBe(false);
    expect(organizationMembershipListSchema.safeParse(null).success).toBe(false);
  });
});
