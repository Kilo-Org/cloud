import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import type { Organization } from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import type * as SessionModule from '@/lib/app-shell/session';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as EffectiveMembership from '@kilocode/web-shared/lib/organizations/effective-membership';
import type * as GuardsModule from './guards';
import { shellUser } from '@/tests/helpers/shell-user.helper';

type MembershipRow = {
  role: OrganizationRole;
  organizationId: string;
  membershipOrganizationId: string;
  organization: Organization;
};

jest.mock('@/lib/app-shell/session', () => ({
  readActiveAppShellSession: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  assertOrganizationSso: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/effective-membership', () => {
  const actual = jest.requireActual<typeof EffectiveMembership>(
    '@kilocode/web-shared/lib/organizations/effective-membership'
  );
  return {
    ...actual,
    loadEffectiveMembershipRowsWithOrganization: jest.fn(),
  };
});

const { readActiveAppShellSession } =
  jest.requireMock<typeof SessionModule>('@/lib/app-shell/session');
const { assertOrganizationSso } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { loadEffectiveMembershipRowsWithOrganization } = jest.requireMock<
  typeof EffectiveMembership
>('@kilocode/web-shared/lib/organizations/effective-membership');
const { loadAppShellOrganization, authorizeAppShellOrganization } =
  jest.requireActual<typeof GuardsModule>('./guards');

const mockActiveSession = jest.mocked(readActiveAppShellSession);
const mockAssertOrganizationSso = jest.mocked(assertOrganizationSso);
const mockLoadMembership = jest.mocked(loadEffectiveMembershipRowsWithOrganization);

function organization(id: string): Organization {
  return { id } as Organization;
}

function activeSession(browserSso?: { ssoOrganizationId?: string; workosOrganizationId?: string }) {
  return {
    session: { userId: 'user-1', webSessionBinding: null, utsSessionId: null },
    user: shellUser('user-1'),
    ...(browserSso === undefined ? {} : { browserSso }),
  };
}

beforeEach(() => {
  mockActiveSession.mockReset();
  mockAssertOrganizationSso.mockReset();
  mockLoadMembership.mockReset();
  mockLoadMembership.mockResolvedValue([]);
});

describe('loadAppShellOrganization', () => {
  it('returns the highest-priority role across direct and inherited membership rows', async () => {
    const org = organization('11111111-1111-4111-8111-111111111111');
    mockLoadMembership.mockResolvedValue([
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
    ]);

    await expect(loadAppShellOrganization({ id: 'user-id' } as never, org.id)).resolves.toEqual({
      organization: org,
      role: 'owner',
    });
    expect(mockLoadMembership).toHaveBeenCalledTimes(1);
  });

  it('returns null without querying for a malformed organization id', async () => {
    await expect(
      loadAppShellOrganization({ id: 'user-id' } as never, 'not-a-uuid')
    ).resolves.toBeNull();
    expect(mockLoadMembership).not.toHaveBeenCalled();
  });

  it('returns null when the caller has no effective membership', async () => {
    await expect(
      loadAppShellOrganization({ id: 'user-id' } as never, '11111111-1111-4111-8111-111111111111')
    ).resolves.toBeNull();
    expect(mockLoadMembership).toHaveBeenCalledTimes(1);
  });
});

describe('authorizeAppShellOrganization', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const org = organization(ORG_ID);

  function membership(role: OrganizationRole): MembershipRow[] {
    return [{ role, organizationId: ORG_ID, membershipOrganizationId: ORG_ID, organization: org }];
  }

  it('fails closed with session_expired when there is no active shell session', async () => {
    mockActiveSession.mockResolvedValue(null);

    await expect(authorizeAppShellOrganization(ORG_ID)).resolves.toEqual({
      ok: false,
      reason: 'session_expired',
    });
    expect(mockLoadMembership).not.toHaveBeenCalled();
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  it('fails closed with not_member when membership is missing', async () => {
    mockActiveSession.mockResolvedValue(activeSession());
    mockLoadMembership.mockResolvedValue([]);

    await expect(authorizeAppShellOrganization(ORG_ID)).resolves.toEqual({
      ok: false,
      reason: 'not_member',
    });
    expect(mockAssertOrganizationSso).not.toHaveBeenCalled();
  });

  it('fails closed with sso_required when the SSO policy rejects a legacy session', async () => {
    mockActiveSession.mockResolvedValue(activeSession());
    mockLoadMembership.mockResolvedValue(membership('owner'));
    mockAssertOrganizationSso.mockRejectedValue(
      new TRPCError({ code: 'FORBIDDEN', message: 'This organization requires SSO sign-in' })
    );

    await expect(authorizeAppShellOrganization(ORG_ID)).resolves.toEqual({
      ok: false,
      reason: 'sso_required',
    });
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
  });

  it('fails closed with sso_unavailable when the SSO policy cannot be verified', async () => {
    mockActiveSession.mockResolvedValue(activeSession());
    mockLoadMembership.mockResolvedValue(membership('member'));
    mockAssertOrganizationSso.mockRejectedValue(new Error('policy lookup failed'));

    await expect(authorizeAppShellOrganization(ORG_ID)).resolves.toEqual({
      ok: false,
      reason: 'sso_unavailable',
    });
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso: {} }, ORG_ID);
  });

  it('forwards verified browser SSO provenance and returns the active session and access', async () => {
    const browserSso = { ssoOrganizationId: 'org-kilo', workosOrganizationId: 'org-workos' };
    const active = activeSession(browserSso);
    mockActiveSession.mockResolvedValue(active);
    mockLoadMembership.mockResolvedValue(membership('admin'));
    mockAssertOrganizationSso.mockResolvedValue(undefined);

    await expect(authorizeAppShellOrganization(ORG_ID)).resolves.toEqual({
      ok: true,
      active,
      access: { organization: org, role: 'admin' },
    });
    expect(mockAssertOrganizationSso).toHaveBeenCalledWith({ browserSso }, ORG_ID);
  });
});
