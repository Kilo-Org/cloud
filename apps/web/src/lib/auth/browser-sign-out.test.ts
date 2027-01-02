const mockToastError = jest.fn();
const mockPosthogReset = jest.fn();
const mockPosthog = {
  __loaded: true,
  reset: (...args: unknown[]) => mockPosthogReset(...args),
};

jest.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  BrowserSessionModeContext,
  SignOutUnfinishedError,
  finishPendingBrowserEnd,
  isPeerSignOutNotice,
  signOutBrowser,
  useBrowserSignOut,
  withLocalSignOutNotice,
  type BrowserSignOutAttemptOptions,
} from './browser-sign-out';
import {
  utsEndEndedResponseSchema,
  utsEndNothingPendingResponseSchema,
  utsEndPreparedResponseSchema,
  utsEndReceiptSchema,
  utsEndRequestSchema,
} from './uts-end-contract';

const END = '/api/auth/uts/end';

const PEER_KEY = 'nextauth.message';

const assign = jest.fn();
const setItem = jest.fn((_key: string, _value: string) => undefined);
let fetchSpy: jest.SpiedFunction<typeof fetch>;

function installSessionStorage(entries: Record<string, string>) {
  const values = new Map(Object.entries(entries));
  const removeItem = jest.fn((key: string) => {
    values.delete(key);
  });
  const sessionStorage = {
    get length() {
      return values.size;
    },
    key: (index: number) => Array.from(values.keys())[index] ?? null,
    removeItem,
  };
  Object.assign(globalThis.window as object, { sessionStorage });
  return { values, removeItem };
}

const receipt = 'r'.repeat(43);

function prepared(): Response {
  return Response.json({ status: 'prepared', receipt });
}

function confirmed(): Response {
  return Response.json({ status: 'ended' });
}

function answer(status: number, headers?: HeadersInit): Response {
  return new Response('{}', { status, headers });
}

function signOutBodies(): unknown[] {
  return fetchSpy.mock.calls.map(([, init]) =>
    typeof init?.body === 'string' ? JSON.parse(init.body) : null
  );
}

function deferredResponse() {
  const { promise, resolve } = Promise.withResolvers<Response>();
  return { promise, resolve };
}

function postedPaths(): unknown[] {
  return fetchSpy.mock.calls.map(([path]) => path);
}

beforeEach(() => {
  mockToastError.mockClear();
  assign.mockClear();
  mockPosthogReset.mockReset();
  mockPosthog.__loaded = true;
  setItem.mockReset();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  // Any request a test did not plan is a defect, not a real network call.
  fetchSpy.mockRejectedValue(new Error('Unexpected fetch'));
  Object.assign(globalThis, {
    window: { location: { assign }, localStorage: { setItem }, posthog: mockPosthog },
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

describe('UTS mode signs out only what the server confirmed', () => {
  test('a bound sign-out forwards the rendered account to the cookie-free prepare', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', {
      callbackUrl: '/',
      revokeAllBrowsers: true,
      expectedUserId: 'user-a',
    });
    expect(signOutBodies()).toEqual([
      { action: 'prepare', revokeAllBrowsers: true, expectedUserId: 'user-a' },
      { action: 'commit', receipt },
    ]);
  });

  test('an unbound sign-out sends no account binding at all', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true });
    expect(signOutBodies()[0]).toEqual({ action: 'prepare', revokeAllBrowsers: true });
  });

  test('an already-settled prepare completes exactly once without sending commit', async () => {
    fetchSpy.mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/users/sign_in', revokeAllBrowsers: true });
    expect(postedPaths()).toEqual([END]);
    expect(signOutBodies()).toEqual([{ action: 'prepare', revokeAllBrowsers: true }]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
  });

  test.each([
    [200, { status: 'ended', receipt }],
    [202, { status: 'ended' }],
    [409, { status: 'ended' }],
  ] as const)(
    'invalid settlement prepare %s never completes or navigates',
    async (status, body) => {
      fetchSpy.mockResolvedValueOnce(Response.json(body, { status }));
      await expect(signOutBrowser('uts', { callbackUrl: '/' })).rejects.toBeInstanceOf(
        SignOutUnfinishedError
      );
      expect(postedPaths()).toEqual([END]);
      expect(setItem).not.toHaveBeenCalled();
      expect(assign).not.toHaveBeenCalled();
    }
  );
  test('one original-account operation tells peers only after the server confirms commit', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true });
    expect(postedPaths()).toEqual([END, END]);
    expect(signOutBodies()).toEqual([
      { action: 'prepare', revokeAllBrowsers: true },
      { action: 'commit', receipt },
    ]);
    expect(assign).toHaveBeenCalledWith('/');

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
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    setItem.mockImplementation(() => {
      throw new DOMException('denied', 'SecurityError');
    });
    await signOutBrowser('uts', { callbackUrl: '/' });
    expect(postedPaths()).toEqual([END, END]);
    expect(signOutBodies()[0]).toEqual({ action: 'prepare', revokeAllBrowsers: false });
    expect(assign).toHaveBeenCalledWith('/');
  });

  test('an unavailable prepare cannot end anything and has no resumable receipt', async () => {
    fetchSpy.mockResolvedValue(answer(503, { 'Retry-After': '7' }));
    await expect(
      signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true })
    ).rejects.toEqual(new SignOutUnfinishedError(7));
    expect(postedPaths()).toEqual([END]);
    expect(signOutBodies()).toEqual([{ action: 'prepare', revokeAllBrowsers: true }]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('an end UTS did not confirm leaves the page where it is', async () => {
    fetchSpy
      .mockResolvedValueOnce(prepared())
      .mockResolvedValueOnce(answer(503, { 'Retry-After': '3' }));
    const signOut = signOutBrowser('uts', { callbackUrl: '/users/sign_in' });
    await expect(signOut).rejects.toBeInstanceOf(SignOutUnfinishedError);
    await expect(signOut).rejects.toMatchObject({ retryAfterSeconds: 3 });
    expect(postedPaths()).toEqual([END, END]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a lost commit reply resumes only the original receipt and never prepares again', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockRejectedValueOnce(new TypeError('network'));
    const error: unknown = await signOutBrowser('uts', {
      callbackUrl: '/',
      revokeAllBrowsers: true,
    }).catch(reason => reason);
    if (!(error instanceof SignOutUnfinishedError) || !error.resume)
      throw new Error('Expected a pinned retry');
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    fetchSpy.mockResolvedValueOnce(confirmed());
    await error.resume();
    expect(postedPaths()).toEqual([END, END, END]);
    expect(signOutBodies()).toEqual([
      { action: 'prepare', revokeAllBrowsers: true },
      { action: 'commit', receipt },
      { action: 'commit', receipt },
    ]);
    expect(assign).toHaveBeenCalledWith('/');
    expect(setItem).toHaveBeenCalledTimes(1);
  });

  test('a lost prepare reply is an unfinished sign-out without automatic preparation or retry', async () => {
    fetchSpy.mockRejectedValue(new TypeError('network'));
    await expect(signOutBrowser('uts', { callbackUrl: '/' })).rejects.toMatchObject({
      retryAfterSeconds: null,
    });
    expect(signOutBodies()).toEqual([{ action: 'prepare', revokeAllBrowsers: false }]);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(mockPosthogReset).not.toHaveBeenCalled();
  });

  test('a confirmed UTS sign-out resets browser analytics identity before navigating', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/users/sign_in' });
    expect(mockPosthogReset).toHaveBeenCalledTimes(1);
    expect(mockPosthogReset.mock.invocationCallOrder[0]!).toBeLessThan(
      assign.mock.invocationCallOrder[0]!
    );
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
  });

  test('a loaded PostHog client is not reset while it is still initializing', async () => {
    mockPosthog.__loaded = false;
    try {
      fetchSpy.mockResolvedValueOnce(confirmed());
      await signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true });
      expect(mockPosthogReset).not.toHaveBeenCalled();
    } finally {
      mockPosthog.__loaded = true;
    }
  });

  test('a confirmed sign-out finishes when no browser analytics client is exposed', async () => {
    delete (globalThis.window as { posthog?: unknown }).posthog;
    fetchSpy.mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/', revokeAllBrowsers: true });
    expect(mockPosthogReset).not.toHaveBeenCalled();
    expect(assign).toHaveBeenCalledWith('/');
  });
  test('a confirmed sign-out clears this tab local sessions before navigating', async () => {
    const { values, removeItem } = installSessionStorage({
      'cloud-agent:local-sessions:user-a:personal': '[]',
      'cloud-agent:local-sessions:user-a:org-1': '[]',
      'unrelated-key': 'keep',
    });
    fetchSpy.mockResolvedValueOnce(confirmed());

    await signOutBrowser('uts', { callbackUrl: '/users/sign_in' });

    expect(removeItem.mock.calls.map(([key]) => key)).toEqual(
      expect.arrayContaining([
        'cloud-agent:local-sessions:user-a:personal',
        'cloud-agent:local-sessions:user-a:org-1',
      ])
    );
    expect(removeItem).not.toHaveBeenCalledWith('unrelated-key');
    expect(values.has('unrelated-key')).toBe(true);
    expect(removeItem.mock.calls).toHaveLength(2);
    expect(removeItem.mock.invocationCallOrder[0]).toBeLessThan(
      assign.mock.invocationCallOrder[0]!
    );
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
  });

  test('an analytics reset failure never blocks a confirmed sign-out', async () => {
    mockPosthogReset.mockImplementationOnce(() => {
      throw new Error('analytics unavailable');
    });
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await signOutBrowser('uts', { callbackUrl: '/users/sign_in' });
    expect(mockPosthogReset).toHaveBeenCalledTimes(1);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
  });
});

describe('finishPendingBrowserEnd finishes only the sign-out this browser still owes', () => {
  const pendingPrepare = { action: 'prepare', revokeAllBrowsers: false, pendingEndOnly: true };

  test('a pending end is prepared in pending-end-only mode, committed, then announced', async () => {
    fetchSpy.mockResolvedValueOnce(prepared()).mockResolvedValueOnce(confirmed());
    await expect(finishPendingBrowserEnd('/users/sign_in?callbackPath=%2Fprofile')).resolves.toBe(
      'ended'
    );
    expect(signOutBodies()).toEqual([pendingPrepare, { action: 'commit', receipt }]);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith('/users/sign_in?callbackPath=%2Fprofile');
  });

  test('a browser that owes no end commits nothing, tells no peer and leaves navigation to the page', async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ status: 'nothing_pending' }, { status: 409 }));
    await expect(finishPendingBrowserEnd('/users/sign_in')).resolves.toBe('nothing_pending');
    expect(signOutBodies()).toEqual([pendingPrepare]);
    expect(setItem).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  test('an unavailable prepare is unfinished without a pinned receipt', async () => {
    fetchSpy.mockResolvedValueOnce(answer(503, { 'Retry-After': '7' }));
    const error: unknown = await finishPendingBrowserEnd('/users/sign_in').catch(reason => reason);
    expect(error).toEqual(new SignOutUnfinishedError(7));
    expect(error).toMatchObject({ resume: undefined });
    expect(signOutBodies()).toEqual([pendingPrepare]);
    expect(assign).not.toHaveBeenCalled();
  });

  test.each([500, 502, 504])(
    'a %s prepare is unfinished and retryable, not a refusal',
    async status => {
      fetchSpy.mockResolvedValueOnce(answer(status, { 'Retry-After': '7' }));
      const error: unknown = await finishPendingBrowserEnd('/users/sign_in').catch(
        reason => reason
      );
      // Only a 503 names when to retry; the prepare pinned no receipt to resume.
      expect(error).toBeInstanceOf(SignOutUnfinishedError);
      expect(error).toMatchObject({ retryAfterSeconds: null, resume: undefined });
      expect(assign).not.toHaveBeenCalled();
      expect(setItem).not.toHaveBeenCalled();
    }
  );

  test.each([400, 403])('a %s prepare is a final refusal', async status => {
    fetchSpy.mockResolvedValueOnce(Response.json({ status: 'forbidden' }, { status }));
    await expect(finishPendingBrowserEnd('/users/sign_in')).resolves.toBe('refused');
    expect(assign).not.toHaveBeenCalled();
  });

  test('an end confirmed after its page aborted never navigates or tells peers', async () => {
    const commit = deferredResponse();
    const commitSent = Promise.withResolvers<void>();
    fetchSpy.mockResolvedValueOnce(prepared()).mockImplementationOnce(() => {
      commitSent.resolve();
      return commit.promise;
    });
    const controller = new AbortController();
    const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
    await commitSent.promise;
    expect(fetchSpy.mock.calls.map(([, init]) => init?.signal)).toEqual([
      controller.signal,
      controller.signal,
    ]);
    controller.abort();
    commit.resolve(confirmed());
    await expect(finishing).rejects.toMatchObject({ name: 'AbortError' });
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test('a settled prepare after its page aborted never navigates', async () => {
    const prepare = deferredResponse();
    fetchSpy.mockReturnValueOnce(prepare.promise);
    const controller = new AbortController();
    const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
    controller.abort();
    prepare.resolve(confirmed());
    await expect(finishing).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  // Real `fetch` rejects with the signal's reason once it aborts mid-flight.
  function sentUntilAborted() {
    const sent = Promise.withResolvers<void>();
    return {
      sent: sent.promise,
      fetch: (_input: unknown, init?: RequestInit) => {
        sent.resolve();
        const { promise, reject } = Promise.withResolvers<Response>();
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        return promise;
      },
    };
  }

  test('a prepare aborted in flight rejects with the abort reason', async () => {
    const prepare = sentUntilAborted();
    fetchSpy.mockImplementationOnce(prepare.fetch);
    const controller = new AbortController();
    const reason = new Error('page left');
    const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
    await prepare.sent;
    controller.abort(reason);
    await expect(finishing).rejects.toBe(reason);
    expect(assign).not.toHaveBeenCalled();
  });

  test('a commit aborted in flight rejects with the abort reason', async () => {
    const commit = sentUntilAborted();
    fetchSpy.mockResolvedValueOnce(prepared()).mockImplementationOnce(commit.fetch);
    const controller = new AbortController();
    const reason = new Error('page left');
    const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
    await commit.sent;
    controller.abort(reason);
    await expect(finishing).rejects.toBe(reason);
    expect(assign).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
  });

  test.each([
    ['nothing pending', () => Response.json({ status: 'nothing_pending' }, { status: 409 })],
    ['a refusal', () => Response.json({ status: 'forbidden' }, { status: 403 })],
    ['a 502', () => new Response('{}', { status: 502 })],
  ])(
    'a prepare answering %s after its page aborted rejects with the abort reason',
    async (_label, reply) => {
      const prepare = deferredResponse();
      fetchSpy.mockReturnValueOnce(prepare.promise);
      const controller = new AbortController();
      const reason = new Error('page left');
      const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
      controller.abort(reason);
      prepare.resolve(reply());
      await expect(finishing).rejects.toBe(reason);
      expect(assign).not.toHaveBeenCalled();
    }
  );

  test('a commit answering 503 after its page aborted rejects with the abort reason', async () => {
    const commit = deferredResponse();
    const commitSent = Promise.withResolvers<void>();
    fetchSpy.mockResolvedValueOnce(prepared()).mockImplementationOnce(() => {
      commitSent.resolve();
      return commit.promise;
    });
    const controller = new AbortController();
    const reason = new Error('page left');
    const finishing = finishPendingBrowserEnd('/users/sign_in', controller.signal);
    await commitSent.promise;
    controller.abort(reason);
    commit.resolve(answer(503, { 'Retry-After': '3' }));
    await expect(finishing).rejects.toBe(reason);
    expect(assign).not.toHaveBeenCalled();
  });

  test('a refused prepare is final and navigates nowhere', async () => {
    fetchSpy.mockResolvedValueOnce(
      Response.json({ status: 'fresh_action_required' }, { status: 409 })
    );
    await expect(finishPendingBrowserEnd('/users/sign_in')).resolves.toBe('refused');
    expect(signOutBodies()).toEqual([pendingPrepare]);
    expect(setItem).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
  });

  test('an unconfirmed commit resumes the same receipt', async () => {
    fetchSpy
      .mockResolvedValueOnce(prepared())
      .mockResolvedValueOnce(answer(503, { 'Retry-After': '3' }));
    const error: unknown = await finishPendingBrowserEnd('/users/sign_in').catch(reason => reason);
    if (!(error instanceof SignOutUnfinishedError) || !error.resume)
      throw new Error('Expected a pinned retry');
    expect(error.retryAfterSeconds).toBe(3);
    expect(assign).not.toHaveBeenCalled();
    fetchSpy.mockResolvedValueOnce(confirmed());
    await error.resume();
    expect(signOutBodies()).toEqual([
      pendingPrepare,
      { action: 'commit', receipt },
      { action: 'commit', receipt },
    ]);
    expect(assign).toHaveBeenCalledWith('/users/sign_in');
  });
});

describe('withLocalSignOutNotice', () => {
  test.each([
    ['a bare relative path', '/users/sign_in', '/users/sign_in?signout_scope=local'],
    [
      'an existing query',
      '/users/sign_in?callbackPath=%2Fadmin%2Fusers',
      '/users/sign_in?callbackPath=%2Fadmin%2Fusers&signout_scope=local',
    ],
    [
      'a fragment',
      '/users/sign_in?callbackPath=%2Fadmin#step',
      '/users/sign_in?callbackPath=%2Fadmin&signout_scope=local#step',
    ],
    [
      'an absolute URL',
      'https://app.example.test/users/sign_in?next=%2Fadmin',
      'https://app.example.test/users/sign_in?next=%2Fadmin&signout_scope=local',
    ],
    // The marker is a mobile-safe, idempotent value, never a duplicated parameter.
    [
      'an existing marker',
      '/users/sign_in?signout_scope=other',
      '/users/sign_in?signout_scope=local',
    ],
  ])('marks %s and keeps every other part', (_name, callbackUrl, expected) => {
    expect(withLocalSignOutNotice(callbackUrl)).toBe(expected);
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
  function attemptFrom(mode: 'uts' = 'uts') {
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

  test('reports an account change from the sign-out endpoint without retrying', async () => {
    fetchSpy.mockResolvedValueOnce(Response.json({ error: 'session_changed' }, { status: 409 }));
    const onUnfinished = jest.fn();

    await expect(
      attemptFrom('uts')({ callbackUrl: '/', expectedUserId: 'user-a', onUnfinished })
    ).resolves.toBe(false);

    expect(postedPaths()).toEqual([END]);
    expect(mockToastError).toHaveBeenCalledWith(
      'Your sign-in changed. Refresh the page, then sign out.'
    );
    expect(onUnfinished).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  test('a second attempt in flight is refused without a request or a toast', async () => {
    const end = deferredResponse();
    fetchSpy.mockReturnValueOnce(end.promise).mockResolvedValueOnce(confirmed());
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

    end.resolve(prepared());
    await expect(first).resolves.toBe(true);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);

    // A finished sign-out keeps its admission: the page is leaving, so nothing ends it twice.
    await expect(attempt(options)).resolves.toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(setItem).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledTimes(1);
  });

  test('the toast retries a commit on the same receipt, not a new account selection', async () => {
    fetchSpy.mockResolvedValueOnce(prepared());
    fetchSpy.mockResolvedValueOnce(answer(503, { 'Retry-After': '7' }));
    fetchSpy.mockResolvedValueOnce(confirmed());
    const attempt = attemptFrom('uts');
    const onStart = jest.fn();
    const onUnfinished = jest.fn();
    const options: BrowserSignOutAttemptOptions = { callbackUrl: '/', onStart, onUnfinished };

    await expect(attempt(options)).resolves.toBe(false);
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onUnfinished).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(
      "Sign-out isn't confirmed yet.",
      expect.objectContaining({ action: expect.objectContaining({ label: 'Try again' }) })
    );

    const left = Promise.withResolvers<void>();
    assign.mockImplementationOnce(() => left.resolve());
    const retry = mockToastError.mock.calls[0][1].action.onClick;
    retry();
    await left.promise;
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(signOutBodies()).toEqual([
      { action: 'prepare', revokeAllBrowsers: false },
      { action: 'commit', receipt },
      { action: 'commit', receipt },
    ]);
    expect(assign).toHaveBeenCalledTimes(1);
  });
});

describe('UTS end wire contract', () => {
  test('accepts only 43-character base64url receipts for requests and responses', () => {
    const receipt = 'r'.repeat(43);
    expect(utsEndReceiptSchema.safeParse(receipt).success).toBe(true);
    expect(utsEndReceiptSchema.safeParse('r'.repeat(44)).success).toBe(false);
    expect(utsEndRequestSchema.safeParse({ action: 'commit', receipt }).success).toBe(true);
    expect(utsEndPreparedResponseSchema.safeParse({ status: 'prepared', receipt }).success).toBe(
      true
    );
    expect(
      utsEndPreparedResponseSchema.safeParse({ status: 'prepared', receipt: `${receipt}r` }).success
    ).toBe(false);
    expect(utsEndEndedResponseSchema.safeParse({ status: 'ended' }).success).toBe(true);
    expect(
      utsEndNothingPendingResponseSchema.safeParse({ status: 'nothing_pending' }).success
    ).toBe(true);
  });
});
