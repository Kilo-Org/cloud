import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acceptOrganizationInviteRequest } from './accept-invite-client';

const mocks = vi.hoisted(() => ({
  token: vi.fn<(scope: string, epoch?: number) => Promise<string>>(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: mocks.token,
  kiloApiOrigin: () => 'https://app.kilo.ai',
}));

vi.mock('@/lib/auth/uts-config', () => ({
  ORGANIZATIONS_MEMBERS_WRITE_SCOPE: 'kilo-api:organizations.members.write',
}));

vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 11,
}));

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('acceptOrganizationInviteRequest', () => {
  beforeEach(() => {
    mocks.token.mockReset().mockResolvedValue('mobile-access-token');
    mocks.fetch.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts the token with the members-write bearer and returns the joined organization', async () => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ organizationId: 'org-1', organizationName: 'Acme' }, 200)
    );

    await expect(acceptOrganizationInviteRequest('invite-token', 7)).resolves.toEqual({
      kind: 'accepted',
      organizationId: 'org-1',
      organizationName: 'Acme',
    });
    expect(mocks.token).toHaveBeenCalledWith('kilo-api:organizations.members.write', 7);
    expect(mocks.fetch).toHaveBeenCalledWith(
      'https://app.kilo.ai/app-shell/api/accept-invite',
      expect.objectContaining({
        method: 'POST',
        headers: {
          authorization: 'Bearer mobile-access-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: 'invite-token' }),
      })
    );
  });

  it('classifies a 403 sso_required response as sso-required', async () => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ status: 'sso_required', error: 'sso_required' }, 403)
    );

    await expect(acceptOrganizationInviteRequest('invite-token')).resolves.toEqual({
      kind: 'sso-required',
    });
  });

  it.each([
    ['not_found', 404],
    ['expired', 410],
    ['already_accepted', 409],
    ['different_email', 403],
    ['no_longer_valid', 410],
  ] as const)('classifies an invalid invitation (%s) with its reason', async (reason, status) => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ status: 'invalid', reason, error: 'Inspection failed' }, status)
    );

    const outcome = await acceptOrganizationInviteRequest('invite-token');
    expect(outcome).toMatchObject({ kind: 'invalid', reason });
  });

  it('classifies a server or transport failure as retryable', async () => {
    mocks.fetch.mockResolvedValueOnce(jsonResponse({ error: 'internal' }, 500));
    await expect(acceptOrganizationInviteRequest('invite-token')).resolves.toMatchObject({
      kind: 'error',
      retryable: true,
    });

    mocks.fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(acceptOrganizationInviteRequest('invite-token')).resolves.toMatchObject({
      kind: 'error',
      retryable: true,
    });
  });

  it('classifies a non-retryable refusal as a terminal error', async () => {
    mocks.fetch.mockResolvedValue(jsonResponse({ error: 'unauthorized' }, 401));

    await expect(acceptOrganizationInviteRequest('invite-token')).resolves.toMatchObject({
      kind: 'error',
      retryable: false,
    });
  });
});
