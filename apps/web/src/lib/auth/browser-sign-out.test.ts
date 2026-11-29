const mockSignOut = jest.fn(async (_options: { callbackUrl: string }) => undefined);
const mockToastError = jest.fn();

jest.mock('next-auth/react', () => ({
  signOut: (options: { callbackUrl: string }) => mockSignOut(options),
}));

jest.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BrowserSessionModeContext,
  SignOutUnfinishedError,
  isPeerSignOutNotice,
  signOutBrowser,
  useBrowserSignOut,
  type BrowserSignOutAttemptOptions,
} from './browser-sign-out';

const REVOKE = '/api/auth/revoke-web-session';
const END = '/api/auth/uts/end';

const PEER_KEY = 'nextauth.message';

const assign = jest.fn();
const setItem = jest.fn((_key: string, _value: string) => undefined);
let fetchSpy: jest.SpiedFunction<typeof fetch>;

function answer(status: number, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify({}), { status, headers });
}

function deferredResponse() {
  const { promise, resolve } = Promise.withResolvers<Response>();
  return { promise, resolve };
}

function postedPaths(): unknown[] {
  return fetchSpy.mock.calls.map(([path]) => path);
}

beforeEach(() => {
  mockSignOut.mockClear();
  mockToastError.mockClear();
  assign.mockClear();
  setItem.mockReset();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  // Any request a test did not plan is a defect, not a real network call.
  fetchSpy.mockRejectedValue(new Error('Unexpected fetch'));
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

describe('useBrowserSignOut admits one UTS sign-out at a time', () => {
  // Renders the hook once and keeps the callable that render returned: a hook instance, like one
  // mounted control, with its own admission.
  function attemptFrom(mode: 'nextauth' | 'uts') {
    let attempt: ((options: BrowserSignOutAttemptOptions) => Promise<boolean>) | undefined;
    function Probe() {
      attempt = useBrowserSignOut();
      return null;
    }
    renderToStaticMarkup(
      createElement(BrowserSessionModeContext.Provider, { value: mode }, createElement(Probe))
    );
    if (!attempt) throw new Error('The probe did not capture the sign-out attempt');
    return attempt;
  }

  test('a second attempt in flight is refused without a request or a toast', async () => {
    const end = deferredResponse();
    fetchSpy.mockReturnValueOnce(end.promise);
    const attempt = attemptFrom('uts');
    const onStart = jest.fn();
    const onUnfinished = jest.fn();
    const options: BrowserSignOutAttemptOptions = { callbackUrl: '/', onStart, onUnfinished };

    const first = attempt(options);
    await expect(attempt(options)).resolves.toBe(false);

    // The refused attempt starts nothing: no end, no pending state, no advice to try again.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onUnfinished).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();

    end.resolve(answer(200));
    await expect(first).resolves.toBe(true);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);

    // A finished sign-out keeps its admission: the page is leaving, so nothing ends it twice.
    await expect(attempt(options)).resolves.toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  test('a real failure releases the attempt for the retry control', async () => {
    fetchSpy.mockResolvedValueOnce(answer(503, { 'Retry-After': '7' }));
    fetchSpy.mockResolvedValueOnce(answer(200));
    const attempt = attemptFrom('uts');
    const onStart = jest.fn();
    const onUnfinished = jest.fn();
    const options: BrowserSignOutAttemptOptions = { callbackUrl: '/', onStart, onUnfinished };

    await expect(attempt(options)).resolves.toBe(false);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onUnfinished).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(
      "Sign-out isn't confirmed yet. Try again.",
      expect.objectContaining({ action: expect.objectContaining({ label: 'Try again' }) })
    );

    // The toast's retry calls this same attempt; a confirmed end is the only success.
    await expect(attempt(options)).resolves.toBe(true);
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls).toEqual([
      [END, { method: 'POST' }],
      [END, { method: 'POST' }],
    ]);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  test('NextAuth mode keeps its own sign-out, with no admission', async () => {
    const pendingSignOut = Promise.withResolvers<undefined>();
    mockSignOut.mockImplementationOnce(() => pendingSignOut.promise);
    const attempt = attemptFrom('nextauth');

    const first = attempt({ callbackUrl: '/a' });
    // Both are admitted: NextAuth's sign-out is not this hook's to collapse.
    await expect(attempt({ callbackUrl: '/b' })).resolves.toBe(true);
    pendingSignOut.resolve(undefined);
    await expect(first).resolves.toBe(true);

    expect(mockSignOut.mock.calls).toEqual([[{ callbackUrl: '/a' }], [{ callbackUrl: '/b' }]]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });
});
