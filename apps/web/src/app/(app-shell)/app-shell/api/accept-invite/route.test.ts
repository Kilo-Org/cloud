import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { TRPCError } from '@trpc/server';
import type * as OrganizationsModule from '@kilocode/web-shared/lib/organizations/organizations';
import type * as SsoPolicyModule from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import type * as TrpcInitModule from '@kilocode/web-shared/lib/trpc/init';
import type * as UserModule from '@/lib/user';
import type * as RouteModule from './route';

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  assertMinimumAppVersion: jest.fn(),
}));
jest.mock('@/lib/user', () => ({
  ensureHasValidStytch: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveSsoAuthorityForDomain: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => ({
  acceptOrganizationInvite: jest.fn(),
  getOrganizationById: jest.fn(),
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED:
    'Invitation requires a current organization SSO session',
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked modules and the module under test are required after the mocks
// are registered.
const {
  acceptOrganizationInvite,
  getOrganizationById,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
} = jest.requireMock<typeof OrganizationsModule>(
  '@kilocode/web-shared/lib/organizations/organizations'
);
const { resolveSsoAuthorityForDomain } = jest.requireMock<typeof SsoPolicyModule>(
  '@kilocode/web-shared/lib/organizations/organization-sso-policy'
);
const { getUserFromAuth } = jest.requireMock<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
);
const { assertMinimumAppVersion } = jest.requireMock<typeof TrpcInitModule>(
  '@kilocode/web-shared/lib/trpc/init'
);
const { ensureHasValidStytch } = jest.requireMock<typeof UserModule>('@/lib/user');
const { POST } = jest.requireActual<typeof RouteModule>('./route');

const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedAccept = jest.mocked(acceptOrganizationInvite);
const mockedGetOrganizationById = jest.mocked(getOrganizationById);
const mockedResolveSsoAuthority = jest.mocked(resolveSsoAuthorityForDomain);
const mockedEnsureStytch = jest.mocked(ensureHasValidStytch);
const mockedAssertMinimumAppVersion = jest.mocked(assertMinimumAppVersion);

const USER = { id: 'user-1', google_user_email: 'member@example.com' };
const TOKEN = 'invite-token';

function makeRequest(
  body: unknown,
  headers: Record<string, string | undefined> = {},
  rawBody?: string
): NextRequest {
  const merged: Record<string, string> = {
    host: 'app.kilo.ai',
    origin: 'https://app.kilo.ai',
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return new NextRequest('https://app.kilo.ai/app-shell/api/accept-invite', {
    method: 'POST',
    headers: merged,
    body: rawBody ?? JSON.stringify(body),
  });
}

function authenticated(overrides: Record<string, unknown> = {}) {
  return { user: USER, authFailedResponse: null, ...overrides } as never;
}

function acceptedResult(organizationId = 'org-1') {
  return {
    success: true,
    organizationId,
    role: 'member',
    membershipInserted: true,
    invitation: { id: 'invite-1' },
  } as never;
}

function ssoRequiredResult() {
  return { success: false, error: ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED } as never;
}

describe('POST /app-shell/api/accept-invite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedResolveSsoAuthority.mockReset();
    mockedGetUserFromAuth.mockResolvedValue(authenticated());
    mockedAssertMinimumAppVersion.mockResolvedValue(undefined);
    mockedAccept.mockResolvedValue(acceptedResult());
    mockedGetOrganizationById.mockResolvedValue({ id: 'org-1', name: 'Acme' } as never);
    mockedEnsureStytch.mockResolvedValue(undefined);
  });

  it('refuses a cross-origin cookie submission before authentication', async () => {
    const response = await POST(
      makeRequest(
        { token: TOKEN },
        {
          authorization: undefined,
          origin: 'https://evil.example',
          'sec-fetch-site': 'cross-site',
        }
      )
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  it('runs the minimum app version gate', async () => {
    mockedAssertMinimumAppVersion.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Update required' })
    );

    const request = makeRequest({ token: TOKEN });
    const response = await POST(request);

    expect(mockedAssertMinimumAppVersion).toHaveBeenCalledWith(request.headers);
    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedGetUserFromAuth).not.toHaveBeenCalled();
  });

  it('authenticates with the members write UTS scope and a live session', async () => {
    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(200);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        adminOnly: false,
        uts: {
          scope: KILO_API_UTS_SCOPES.organizationsMembersWrite,
          requiresSession: true,
        },
      })
    );
  });

  it('returns an authentication refusal with no-store', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce({
      authFailedResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as never);

    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  it.each([
    ['a signed organization', { signedOrganizationId: 'org-1' }],
    ['an organization header context', { organizationId: 'org-1' }],
    ['a scoped UTS browser session', { scopedUtsBrowserSession: true }],
  ])('rejects %s as organization-scoped credentials', async (_name, overrides) => {
    mockedGetUserFromAuth.mockResolvedValueOnce(authenticated(overrides));

    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  it('validates the bounded JSON body', async () => {
    const invalid = await POST(makeRequest({ token: '' }));
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get('cache-control')).toBe('no-store');

    const malformed = await POST(makeRequest(undefined, {}, 'not json'));
    expect(malformed.status).toBe(400);

    const oversizedBody = JSON.stringify({ token: 'x'.repeat(5000) });
    const oversized = await POST(
      makeRequest(undefined, { 'content-length': String(oversizedBody.length) }, oversizedBody)
    );
    expect(oversized.status).toBe(413);
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  it('accepts the invitation, marks the account Stytch-valid, and returns the organization', async () => {
    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      organizationId: 'org-1',
      organizationName: 'Acme',
    });
    expect(mockedAccept).toHaveBeenCalledWith(USER.id, TOKEN, {});
    expect(mockedEnsureStytch).toHaveBeenCalledWith(USER.id);
    expect(mockedGetOrganizationById).toHaveBeenCalledWith('org-1');
  });

  it('passes verified interactive UTS SSO provenance when the live domain authority matches', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce(
      authenticated({
        userBearerFamily: 'uts',
        utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: 'workos-1' },
      })
    );
    mockedResolveSsoAuthority.mockResolvedValueOnce({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-source',
      workosOrganizationId: 'workos-1',
    });

    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(200);
    expect(mockedResolveSsoAuthority).toHaveBeenCalledWith('example.com');
    expect(mockedAccept).toHaveBeenCalledWith(USER.id, TOKEN, {
      provider: 'workos',
      ssoSourceOrganizationId: 'org-source',
    });
  });

  it.each([
    [
      'the bearer lacks the sso amr',
      { amr: [], ssoOrganizationId: 'workos-1' },
      { status: 'required', workosOrganizationId: 'workos-1' },
    ],
    [
      'the bearer has no WorkOS organization',
      { amr: ['sso'] },
      { status: 'required', workosOrganizationId: 'workos-1' },
    ],
    [
      'the live authority names another WorkOS organization',
      { amr: ['sso'], ssoOrganizationId: 'workos-1' },
      { status: 'required', workosOrganizationId: 'workos-2' },
    ],
    [
      'the domain no longer requires SSO',
      { amr: ['sso'], ssoOrganizationId: 'workos-1' },
      { status: 'not_required' },
    ],
  ] as const)(
    'fails closed and returns sso_required when %s',
    async (_name, utsInteractiveSso, authority) => {
      mockedGetUserFromAuth.mockResolvedValueOnce(
        authenticated({ userBearerFamily: 'uts', utsInteractiveSso })
      );
      mockedResolveSsoAuthority.mockResolvedValueOnce({
        domain: 'example.com',
        ...authority,
      } as never);
      mockedAccept.mockResolvedValueOnce(ssoRequiredResult());

      const response = await POST(makeRequest({ token: TOKEN }));

      expect(response.status).toBe(403);
      expect(response.headers.get('cache-control')).toBe('no-store');
      await expect(response.json()).resolves.toMatchObject({ status: 'sso_required' });
      expect(mockedAccept).toHaveBeenCalledWith(USER.id, TOKEN, {});
      expect(mockedEnsureStytch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['Invitation not found', 404, 'not_found'],
    ['Invitation has expired', 410, 'expired'],
    ['Invitation has already been accepted', 409, 'already_accepted'],
    ['Invitation is for a different email address', 403, 'different_email'],
    ['Invitation is no longer valid', 410, 'no_longer_valid'],
  ])('maps %s to an invalid invitation response', async (error, status, reason) => {
    mockedAccept.mockResolvedValueOnce({ success: false, error } as never);

    const response = await POST(makeRequest({ token: TOKEN }));

    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toMatchObject({ status: 'invalid', reason });
    expect(mockedEnsureStytch).not.toHaveBeenCalled();
  });
});
