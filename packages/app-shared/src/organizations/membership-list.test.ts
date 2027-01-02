import { describe, expect, it } from 'vitest';

import { OrganizationMembershipListSchema } from './membership-list';

describe('OrganizationMembershipListSchema', () => {
  it('parses full server rows and keeps only the shared fields', () => {
    const parsed = OrganizationMembershipListSchema.safeParse([
      {
        organizationId: 'org-1',
        organizationName: 'Acme',
        role: 'owner',
        inheritedChildren: [
          { organizationId: 'org-1-child', organizationName: 'Child', role: 'owner' },
        ],
      },
    ]);

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toEqual([
      {
        organizationId: 'org-1',
        inheritedChildren: [{ organizationId: 'org-1-child' }],
      },
    ]);
  });

  it('accepts sparse rows and missing, null, or empty inheritedChildren', () => {
    const parsed = OrganizationMembershipListSchema.safeParse([
      { organizationId: 'org-sparse' },
      { organizationId: 'org-null', inheritedChildren: null },
      { organizationId: 'org-empty', inheritedChildren: [] },
      { organizationId: 'org-present', inheritedChildren: [{ organizationId: 'child' }] },
    ]);

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toEqual([
      { organizationId: 'org-sparse' },
      { organizationId: 'org-null', inheritedChildren: null },
      { organizationId: 'org-empty', inheritedChildren: [] },
      { organizationId: 'org-present', inheritedChildren: [{ organizationId: 'child' }] },
    ]);
  });

  it('accepts legacy non-UUID organization ids', () => {
    const parsed = OrganizationMembershipListSchema.safeParse([
      { organizationId: 'legacy-org', inheritedChildren: [{ organizationId: 'legacy-child' }] },
    ]);

    expect(parsed.success).toBe(true);
  });

  it('rejects empty organization ids', () => {
    expect(OrganizationMembershipListSchema.safeParse([{ organizationId: '' }]).success).toBe(
      false
    );
    expect(
      OrganizationMembershipListSchema.safeParse([
        { organizationId: 'org-1', inheritedChildren: [{ organizationId: '' }] },
      ]).success
    ).toBe(false);
  });

  it('rejects invalid non-array payloads', () => {
    const payloads: unknown[] = [null, undefined, {}, { organizations: [] }, 'org-1', [null]];

    for (const payload of payloads) {
      expect(OrganizationMembershipListSchema.safeParse(payload).success).toBe(false);
    }
  });
});
