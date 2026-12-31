import { describe, expect, it } from 'vitest';

import {
  OrganizationMembershipListSchema,
  type OrganizationMembershipList,
} from './membership-list';

describe('OrganizationMembershipListSchema', () => {
  it('accepts the wire shape and ignores extra server fields', () => {
    const parsed = OrganizationMembershipListSchema.parse([
      {
        organizationId: 'org-1',
        organizationName: 'First',
        role: 'owner',
        inheritedChildren: [
          { organizationId: 'org-1-child', organizationName: 'Child', role: 'member' },
        ],
      },
    ]);

    expect(parsed).toEqual([
      {
        organizationId: 'org-1',
        inheritedChildren: [{ organizationId: 'org-1-child' }],
      },
    ]);
  });

  it('accepts payloads that omit inheritedChildren or set it to null', () => {
    const parsed = OrganizationMembershipListSchema.parse([
      { organizationId: 'org-1' },
      { organizationId: 'org-2', inheritedChildren: null },
    ]);

    expect(parsed).toEqual([
      { organizationId: 'org-1' },
      { organizationId: 'org-2', inheritedChildren: null },
    ]);
  });

  it('rejects non-array payloads and entries with an empty organization id', () => {
    const invalidPayloads: unknown[] = [
      { organizations: [] },
      [{ organizationId: '' }],
      [{ organizationId: 'org-1', inheritedChildren: [{ organizationId: '' }] }],
    ];

    for (const payload of invalidPayloads) {
      const parsed = OrganizationMembershipListSchema.safeParse(payload);
      expect(parsed.success).toBe(false);
    }
  });

  it('allows server membership types to be assigned to the shared list types', () => {
    type ServerChild = {
      organizationId: string;
      organizationName: string;
      role: 'owner';
    };
    type ServerEntry = {
      organizationId: string;
      organizationName: string;
      role: 'owner';
      inheritedChildren: ServerChild[];
    };

    const serverEntries: ServerEntry[] = [
      {
        organizationId: 'org-1',
        organizationName: 'First',
        role: 'owner',
        inheritedChildren: [
          { organizationId: 'org-1-child', organizationName: 'Child', role: 'owner' },
        ],
      },
    ];
    const sharedEntries: OrganizationMembershipList = serverEntries;

    expect(sharedEntries).toHaveLength(1);
  });
});
