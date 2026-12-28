import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { readProfileDisplayName } from './profile-read';
import { setSignOutActive } from './sign-out-state';

const mocks = vi.hoisted(() => ({
  kiloApiAccessToken: vi.fn<(scope: string, epoch?: number) => Promise<string>>(),
  kiloApiOrigin: vi.fn(() => 'https://app.example.test'),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: mocks.kiloApiAccessToken,
  kiloApiOrigin: mocks.kiloApiOrigin,
}));

vi.mock('@/lib/client-metadata', () => ({
  buildClientMetadataHeaders: () => ({ 'User-Agent': 'Kilo-Code/test' }),
}));

const PROFILE_SCOPE = 'kilo-api:profile.read';
const originalFetch = globalThis.fetch;

function profileResponse(name = 'Ada Lovelace'): Response {
  return Response.json({
    user: {
      id: 'user-1',
      email: 'ada@example.test',
      name,
      image: 'https://app.example.test/avatar.png',
    },
    hasPersonalAccount: true,
  });
}

beforeEach(() => {
  setSignOutActive(false);
  mocks.kiloApiAccessToken.mockReset().mockResolvedValue('profile-token');
  mocks.kiloApiOrigin.mockClear().mockReturnValue('https://app.example.test');
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  setSignOutActive(false);
});

describe('readProfileDisplayName', () => {
  it('reads GET /api/profile with the profile scope token, client headers, and abort signal', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(profileResponse()));
    globalThis.fetch = fetchMock;
    const controller = new AbortController();
    const epoch = currentAuthEpoch();

    await expect(readProfileDisplayName(controller.signal)).resolves.toBe('Ada Lovelace');

    expect(mocks.kiloApiAccessToken).toHaveBeenCalledWith(PROFILE_SCOPE, epoch);
    expect(fetchMock).toHaveBeenCalledWith('https://app.example.test/api/profile', {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: 'Bearer profile-token',
        'User-Agent': 'Kilo-Code/test',
      },
      signal: controller.signal,
    });
  });

  it('parses the display name from a longer profile response', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(profileResponse('Grace Hopper')));

    await expect(readProfileDisplayName(new AbortController().signal)).resolves.toBe(
      'Grace Hopper'
    );
  });

  it('rejects an HTTP error response', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response('nope', { status: 401 })));

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
  });

  it('rejects a malformed profile response', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(Response.json({ user: { id: 'user-1', name: 42 } }))
    );

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
  });

  it('rejects before minting a token while sign-out is active', async () => {
    setSignOutActive(true);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
    expect(mocks.kiloApiAccessToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects when the auth epoch changes while the token is minted', async () => {
    mocks.kiloApiAccessToken.mockImplementation(() => {
      bumpAuthEpoch();
      return Promise.resolve('profile-token');
    });
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['epoch', 'sign-out'])(
    'rejects a response that lands after an auth %s transition',
    async transition => {
      globalThis.fetch = vi.fn(() => {
        if (transition === 'epoch') {
          bumpAuthEpoch();
        } else {
          setSignOutActive(true);
        }
        return Promise.resolve(profileResponse());
      });

      await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
    }
  );
});
