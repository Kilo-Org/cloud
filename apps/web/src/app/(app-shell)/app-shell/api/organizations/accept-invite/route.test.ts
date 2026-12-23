import { beforeEach, describe, expect, test } from '@jest/globals';
import {
  acceptOrganizationInvite,
  ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { ensureHasValidStytch } from '@/lib/user';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/organizations/organizations', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organizations'
  );
  return { ...actual, acceptOrganizationInvite: jest.fn() };
});
jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));
jest.mock('@/lib/user', () => ({ ensureHasValidStytch: jest.fn() }));

const mockedAccept = jest.mocked(acceptOrganizationInvite);
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedEnsureStytch = jest.mocked(ensureHasValidStytch);

function request(body: unknown = { token: 'invite-token' }): Request {
  return new Request('https://app.kilo.ai/app-shell/api/organizations/accept-invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function utsAuth(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: 'user-1' },
    authFailedResponse: null,
    userBearerFamily: 'uts' as const,
    ...overrides,
  } as never;
}

beforeEach(() => {
  mockedAccept.mockReset();
  mockedGetUserFromAuth.mockReset();
  mockedEnsureStytch.mockReset();
  mockedGetUserFromAuth.mockResolvedValue(utsAuth());
  mockedAccept.mockResolvedValue({
    success: true,
    organizationId: 'org-1',
    role: 'member',
    membershipInserted: true,
  } as never);
});

describe('POST /app-shell/api/organizations/accept-invite', () => {
  test('accepts the invitation with a UTS bearer and refreshes Stytch', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      status: 'accepted',
      organizationId: 'org-1',
    });
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      requestHeaders: expect.any(Headers),
      uts: { scope: KILO_API_UTS_SCOPES.organizationsMembersWrite },
    });
    expect(mockedAccept).toHaveBeenCalledWith('user-1', 'invite-token', {});
    expect(mockedEnsureStytch).toHaveBeenCalledWith('user-1');
  });

  test('forwards interactive WorkOS SSO provenance only when SSO is present', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce(
      utsAuth({
        utsInteractiveSso: { amr: ['pwd', 'sso'], ssoOrganizationId: 'workos-org-1' },
      })
    );

    const response = await POST(request());

    expect(response.status).toBe(200);
    expect(mockedAccept).toHaveBeenCalledWith('user-1', 'invite-token', {
      provider: 'workos',
      ssoSourceOrganizationId: 'workos-org-1',
    });
  });

  test('does not forward an organization when SSO is absent from amr', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce(
      utsAuth({
        utsInteractiveSso: { amr: ['pwd'], ssoOrganizationId: 'workos-org-1' },
      })
    );

    await POST(request());

    expect(mockedAccept).toHaveBeenCalledWith('user-1', 'invite-token', {});
  });

  test('returns 403 sso_required when the organization requires SSO', async () => {
    mockedAccept.mockResolvedValueOnce({
      success: false,
      error: ORGANIZATION_INVITATION_SSO_AUTHENTICATION_REQUIRED,
    } as never);

    const response = await POST(request());

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({ status: 'sso_required' });
    expect(mockedEnsureStytch).not.toHaveBeenCalled();
  });

  test('returns 400 for an invalid or expired invitation', async () => {
    mockedAccept.mockResolvedValueOnce({
      success: false,
      error: 'Invitation has expired',
    } as never);

    const response = await POST(request());

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    await expect(response.json()).resolves.toEqual({
      status: 'invalid',
      error: 'Invitation has expired',
    });
    expect(mockedEnsureStytch).not.toHaveBeenCalled();
  });

  test('refuses a non-UTS authenticated credential', async () => {
    mockedGetUserFromAuth.mockResolvedValueOnce({
      user: { id: 'user-1' },
      authFailedResponse: null,
    } as never);

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  test('returns the auth refusal unchanged with no-store', async () => {
    const refusal = Response.json({ error: 'Unauthorized' }, { status: 401 });
    mockedGetUserFromAuth.mockResolvedValueOnce({
      user: null,
      authFailedResponse: refusal,
      credentialsRejected: true,
    } as never);

    const response = await POST(request());

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  test('rejects a missing or malformed token before accepting', async () => {
    for (const body of [{}, { token: '' }, { token: 42 }, null]) {
      const response = await POST(request(body));
      expect(response.status).toBe(400);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
    expect(mockedAccept).not.toHaveBeenCalled();
  });

  test('rejects an unreadable JSON body before accepting', async () => {
    const response = await POST(
      new Request('https://app.kilo.ai/app-shell/api/organizations/accept-invite', {
        method: 'POST',
        body: '{',
      })
    );

    expect(response.status).toBe(400);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mockedAccept).not.toHaveBeenCalled();
  });
});
