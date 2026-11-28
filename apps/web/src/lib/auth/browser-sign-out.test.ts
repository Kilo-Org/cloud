const mockSignOut = jest.fn(async (_options: { callbackUrl: string }) => undefined);

jest.mock('next-auth/react', () => ({
  signOut: (options: { callbackUrl: string }) => mockSignOut(options),
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { SignOutUnfinishedError, isPeerSignOutNotice, signOutBrowser } from './browser-sign-out';

const REVOKE = '/api/auth/revoke-web-session';
const END = '/api/auth/uts/end';

const PEER_KEY = 'nextauth.message';

const assign = jest.fn();
const setItem = jest.fn((_key: string, _value: string) => undefined);
let fetchSpy: jest.SpiedFunction<typeof fetch>;

function answer(status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({}), { status, headers });
}

function postedPaths(): unknown[] {
  return fetchSpy.mock.calls.map(([path]) => path);
}

beforeEach(() => {
  mockSignOut.mockClear();
  assign.mockClear();
  setItem.mockReset();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  Object.assign(globalThis, { window: { location: { assign }, localStorage: { setItem } } });
});

afterEach(() => {
  jest.restoreAllMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

describe('NextAuth mode keeps the sign-out of before', () => {
  test('the revocation, then the NextAuth sign-out', async () => {
    fetchSpy.mockResolvedValue(answer(200));
    await signOutBrowser('nextauth', { callbackUrl: '/', revokeAllBrowsers: true });
    expect(fetchSpy).toHaveBeenCalledWith(REVOKE, { method: 'POST' });
    expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: '/' });
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('the NextAuth sign-out still runs when the revocation fails, and the failure surfaces', async () => {
    fetchSpy.mockRejectedValue(new TypeError('network'));
    await expect(
      signOutBrowser('nextauth', { callbackUrl: '/', revokeAllBrowsers: true })
    ).rejects.toThrow('network');
    expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: '/' });
  });

  test('without a revocation only the NextAuth sign-out runs', async () => {
    await signOutBrowser('nextauth', { callbackUrl: '/users/sign_in' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockSignOut).toHaveBeenCalledWith({ callbackUrl: '/users/sign_in' });
  });
});

describe('UTS mode signs out only what the server confirmed', () => {
  test('a confirmed revocation and end tell peer tabs, then load the callback, without NextAuth', async () => {
    fetchSpy.mockResolvedValue(answer(200));
    await signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true });
    expect(postedPaths()).toEqual([REVOKE, END]);
    expect(assign).toHaveBeenCalledWith('/');
    expect(mockSignOut).not.toHaveBeenCalled();

    expect(setItem).toHaveBeenCalledTimes(1);
    const [key, value] = setItem.mock.calls[0];
    expect(isPeerSignOutNotice(key, value)).toBe(true);
    // The notice names no user, session or credential: only what happened and when.
    expect(JSON.parse(value)).toEqual({
      event: 'session',
      data: { trigger: 'signout' },
      timestamp: expect.any(Number),
    });
    expect(setItem.mock.invocationCallOrder[0]).toBeLessThan(assign.mock.invocationCallOrder[0]);
  });

  test('a browser that refuses storage still finishes its confirmed sign-out', async () => {
    fetchSpy.mockResolvedValue(answer(200));
    setItem.mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    await signOutBrowser('uts', { callbackUrl: '/' });
    expect(postedPaths()).toEqual([END]);
    expect(assign).toHaveBeenCalledWith('/');
  });

  test('an unchecked revocation stops before the end and keeps the session', async () => {
    fetchSpy.mockResolvedValue(answer(503, { 'Retry-After': '7' }));
    await expect(
      signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true })
    ).rejects.toEqual(new SignOutUnfinishedError(7));
    expect(postedPaths()).toEqual([REVOKE]);
    expect(assign).not.toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('an end UTS did not confirm leaves the page where it is', async () => {
    fetchSpy.mockResolvedValue(answer(503, { 'Retry-After': '3' }));
    const signOut = signOutBrowser('uts', { callbackUrl: '/users/sign_in' });
    await expect(signOut).rejects.toBeInstanceOf(SignOutUnfinishedError);
    await expect(signOut).rejects.toMatchObject({ retryAfterSeconds: 3 });
    expect(postedPaths()).toEqual([END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a confirmed revocation whose end UTS did not confirm tells no peer tab', async () => {
    fetchSpy.mockResolvedValueOnce(answer(200)).mockResolvedValueOnce(answer(503));
    await expect(
      signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true })
    ).rejects.toBeInstanceOf(SignOutUnfinishedError);
    expect(postedPaths()).toEqual([REVOKE, END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a network failure is an unfinished sign-out, never a signed-out page', async () => {
    fetchSpy.mockRejectedValue(new TypeError('network'));
    await expect(signOutBrowser('uts', { callbackUrl: '/' })).rejects.toMatchObject({
      retryAfterSeconds: null,
    });
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('isPeerSignOutNotice', () => {
  test("hears NextAuth's own sign-out message", () => {
    const nextAuthSignOut = JSON.stringify({
      event: 'session',
      data: { trigger: 'signout' },
      timestamp: 1764331200,
    });
    expect(isPeerSignOutNotice(PEER_KEY, nextAuthSignOut)).toBe(true);
  });

  test.each<[string, string | null, string | null]>([
    [
      'a session poll on the same channel',
      PEER_KEY,
      '{"event":"session","data":{"trigger":"getSession"}}',
    ],
    ['another key', 'kilo.other', '{"event":"session","data":{"trigger":"signout"}}'],
    ['a removed value', PEER_KEY, null],
    ['a cleared storage', null, null],
    ['an unreadable value', PEER_KEY, '{not json'],
  ])('ignores %s', (_, key, value) => {
    expect(isPeerSignOutNotice(key, value)).toBe(false);
  });
});
