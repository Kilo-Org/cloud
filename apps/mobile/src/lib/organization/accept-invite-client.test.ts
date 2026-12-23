import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';

import { acceptOrganizationInvite, parseAcceptInviteResponse } from './accept-invite-client';

const mocks = vi.hoisted(() => ({
  accessToken: vi.fn<(scope: string) => Promise<string>>(),
}));

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://web.example.com' }));
vi.mock('@/lib/auth/uts-api', () => ({ kiloApiAccessToken: mocks.accessToken }));
vi.mock('@/lib/client-metadata', () => ({
  buildClientMetadataHeaders: () => ({ 'x-kilo-client': 'mobile' }),
}));

const originalFetch = globalThis.fetch;

function respondWith(status: number, body: unknown = {}): void {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(Response.json(body as never, { status }))
  ) as unknown as typeof fetch;
}

beforeEach(() => {
  mocks.accessToken.mockReset().mockResolvedValue('uts-token');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('parseAcceptInviteResponse', () => {
  it('maps accepted, SSO-required and invalid answers', () => {
    expect(parseAcceptInviteResponse(200, { status: 'accepted', organizationId: 'org-1' })).toEqual(
      { kind: 'accepted', organizationId: 'org-1' }
    );
    expect(parseAcceptInviteResponse(403, { status: 'sso_required' })).toEqual({
      kind: 'sso_required',
    });
    expect(
      parseAcceptInviteResponse(400, { status: 'invalid', error: 'Invitation expired' })
    ).toEqual({ kind: 'invalid', reason: 'Invitation expired' });
  });

  it('treats malformed and unexpected answers as errors', () => {
    expect(parseAcceptInviteResponse(200, { status: 'accepted' })).toEqual({ kind: 'error' });
    expect(parseAcceptInviteResponse(403, { status: 'invalid' })).toEqual({ kind: 'error' });
    expect(parseAcceptInviteResponse(500, { status: 'accepted', organizationId: 'org-1' })).toEqual(
      { kind: 'error' }
    );
    expect(parseAcceptInviteResponse(400, null)).toEqual({ kind: 'invalid', reason: null });
  });
});

describe('acceptOrganizationInvite', () => {
  it('posts the token to the app-shell route with the members write scope', async () => {
    respondWith(200, { status: 'accepted', organizationId: 'org-1' });

    await expect(acceptOrganizationInvite('invite-token')).resolves.toEqual({
      kind: 'accepted',
      organizationId: 'org-1',
    });

    expect(mocks.accessToken).toHaveBeenCalledWith(KILO_API_UTS_SCOPES.organizationsMembersWrite);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://web.example.com/app-shell/api/organizations/accept-invite',
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: 'Bearer uts-token',
          'x-kilo-client': 'mobile',
        },
        body: JSON.stringify({ token: 'invite-token' }),
        credentials: 'omit',
        redirect: 'error',
      }
    );
  });

  it('returns sso_required for a 403 sso_required response', async () => {
    respondWith(403, { status: 'sso_required' });

    await expect(acceptOrganizationInvite('invite-token')).resolves.toEqual({
      kind: 'sso_required',
    });
  });

  it('returns invalid for a 400 response', async () => {
    respondWith(400, { status: 'invalid', error: 'Invitation has expired' });

    await expect(acceptOrganizationInvite('invite-token')).resolves.toEqual({
      kind: 'invalid',
      reason: 'Invitation has expired',
    });
  });

  it('returns error when the server fails or is unreachable', async () => {
    respondWith(503, {});
    await expect(acceptOrganizationInvite('invite-token')).resolves.toEqual({ kind: 'error' });

    globalThis.fetch = vi.fn(() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    await expect(acceptOrganizationInvite('invite-token')).resolves.toEqual({ kind: 'error' });
  });

  it('does not call the server for an empty token', async () => {
    globalThis.fetch = vi.fn() as unknown as typeof fetch;

    await expect(acceptOrganizationInvite('   ')).resolves.toEqual({
      kind: 'invalid',
      reason: null,
    });
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mocks.accessToken).not.toHaveBeenCalled();
  });
});
