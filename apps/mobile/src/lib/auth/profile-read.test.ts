import { CONTROL_PLANE_DEADLINE_MS, RequestDeadlineError } from '@kilocode/event-service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { buildAuthHeaders } from './auth-header';
import { readProfileDisplayName } from './profile-read';
import { setSignOutActive } from './sign-out-state';

const mocks = vi.hoisted(() => ({
  kiloApiAccessToken: vi.fn<(scope: string, epoch?: number) => Promise<string>>(),
}));

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: mocks.kiloApiAccessToken,
}));

vi.mock('@/lib/config', () => ({
  WEB_BASE_URL: 'https://web.example.test',
}));

vi.mock('@/lib/client-metadata', () => ({
  buildClientMetadataHeaders: () => ({ 'User-Agent': 'Kilo-Code/test' }),
}));

const PROFILE_SCOPE = 'kilo-api:profile.read';
const PROFILE_TOKEN = 'profile-token';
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
  mocks.kiloApiAccessToken.mockReset().mockResolvedValue(PROFILE_TOKEN);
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
    expect(fetchMock).toHaveBeenCalledWith('https://web.example.test/api/profile', {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...buildAuthHeaders(PROFILE_TOKEN),
        'User-Agent': 'Kilo-Code/test',
      },
      signal: expect.any(AbortSignal),
    });
  });

  it('parses the display name from a longer profile response', async () => {
    globalThis.fetch = vi.fn(() => Promise.resolve(profileResponse('Grace Hopper')));

    await expect(readProfileDisplayName(new AbortController().signal)).resolves.toBe(
      'Grace Hopper'
    );
  });

  it('rejects an HTTP error response with its status', async () => {
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(Response.json({ error: 'unauthorized' }, { status: 401 }))
    );

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow(
      'Profile request failed with status 401'
    );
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
      return Promise.resolve(PROFILE_TOKEN);
    });
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;

    await expect(readProfileDisplayName(new AbortController().signal)).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not dispatch after the caller aborts while the token is minted', async () => {
    const entered = Promise.withResolvers<undefined>();
    const token = Promise.withResolvers<string>();
    mocks.kiloApiAccessToken.mockImplementation(() => {
      entered.resolve(undefined);
      return token.promise;
    });
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock;
    const controller = new AbortController();
    const aborted = new Error('caller cancelled');
    const pending = readProfileDisplayName(controller.signal);
    const outcome = expect(pending).rejects.toBe(aborted);
    await entered.promise;
    controller.abort(aborted);
    token.resolve(PROFILE_TOKEN);
    await outcome;
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds the read with the control-plane deadline', async () => {
    vi.useFakeTimers();
    try {
      mocks.kiloApiAccessToken.mockReturnValue(Promise.withResolvers<string>().promise);
      const outcome = expect(
        readProfileDisplayName(new AbortController().signal)
      ).rejects.toBeInstanceOf(RequestDeadlineError);
      await vi.advanceTimersByTimeAsync(CONTROL_PLANE_DEADLINE_MS);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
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
