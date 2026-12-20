import { beforeEach, describe, expect, it } from '@jest/globals';
import type { Organization, User } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import { loadAppShellOrganization } from './guards';

type MembershipRow = {
  role: OrganizationRole;
  organizationId: string;
  membershipOrganizationId: string;
  organization: Organization;
};

let membershipRows: MembershipRow[] = [];
let membershipCalls = 0;

jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembership>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRowsWithOrganization: () => {
      membershipCalls++;
      return Promise.resolve(membershipRows);
    },
  };
});

const user = { id: 'user-id' } as User;

function organization(id: string): Organization {
  return { id } as Organization;
}

describe('loadAppShellOrganization', () => {
  beforeEach(() => {
    membershipRows = [];
    membershipCalls = 0;
  });

  it('returns the highest-priority role across direct and inherited membership rows', async () => {
    const org = organization('11111111-1111-4111-8111-111111111111');
    membershipRows = [
      {
        role: 'member',
        organizationId: org.id,
        membershipOrganizationId: org.id,
        organization: org,
      },
      {
        role: 'owner',
        organizationId: org.id,
        membershipOrganizationId: org.id,
        organization: org,
      },
    ];

    await expect(loadAppShellOrganization(user, org.id)).resolves.toEqual({
      organization: org,
      role: 'owner',
    });
    expect(membershipCalls).toBe(1);
  });

  it('returns null without querying for a malformed organization id', async () => {
    await expect(loadAppShellOrganization(user, 'not-a-uuid')).resolves.toBeNull();
    expect(membershipCalls).toBe(0);
  });

  it('returns null when the caller has no effective membership', async () => {
    await expect(
      loadAppShellOrganization(user, '11111111-1111-4111-8111-111111111111')
    ).resolves.toBeNull();
    expect(membershipCalls).toBe(1);
  });
});
