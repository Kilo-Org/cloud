import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextResponse } from 'next/server';
import type { GetAuthResponse } from '@kilocode/web-shared/lib/user/server';
import type * as React from 'react';
import type * as RequestAuth from './request-auth';

const mockGetUserFromAuth = jest.fn<(opts: Record<string, unknown>) => Promise<unknown>>();
const mockUserOrRedirect =
  jest.fn<(auth: unknown, url: string, options: unknown) => Promise<unknown>>();
const mockHeaders = jest.fn<() => Promise<Headers>>();

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof React;
  const globalRecord = globalThis as Record<string, unknown>;
  const stores = (globalRecord.__cloudRequestAuthCacheStores ??= new Map()) as Map<
    object,
    Map<string, unknown>
  >;
  return {
    ...actual,
    cache: <T extends (...args: never[]) => unknown>(fn: T): T => {
      const store = new Map<string, unknown>();
      stores.set(fn, store);
      return ((...args: Parameters<T>) => {
        const key = JSON.stringify(args);
        if (store.has(key)) return store.get(key);
        const value = fn(...args);
        store.set(key, value);
        return value;
      }) as T;
    },
  };
});
jest.mock('next/headers', () => ({ headers: () => mockHeaders() }));
jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: (user: { blocked_at?: unknown; blocked_reason?: unknown }) =>
    Boolean(user.blocked_at || user.blocked_reason),
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (opts: Record<string, unknown>) => mockGetUserFromAuth(opts),
  userOrRedirect: (auth: unknown, url: string, options: unknown) =>
    mockUserOrRedirect(auth, url, options),
}));

let requestAuth: typeof RequestAuth;

beforeAll(async () => {
  requestAuth = await import('./request-auth');
});

function resetRenderCache() {
  const stores = (globalThis as Record<string, unknown>).__cloudRequestAuthCacheStores as
    | Map<object, Map<string, unknown>>
    | undefined;
  for (const store of stores?.values() ?? []) store.clear();
}

beforeEach(() => {
  jest.clearAllMocks();
  resetRenderCache();
  mockHeaders.mockResolvedValue(new Headers());
});

function activeUser(id = 'user-1') {
  return { id, blocked_at: null, blocked_reason: null } as never;
}

describe('cloud request auth memoization', () => {
  it('invokes getUserFromAuth once for the layout, prefetches, and page in one render', async () => {
    const user = activeUser();
    const auth = { user, authFailedResponse: null };
    mockGetUserFromAuth.mockResolvedValue(auth);
    mockUserOrRedirect.mockResolvedValue(user);

    const pageUser = await requestAuth.getCloudUserOrRedirect(
      '/users/sign_in?callbackPath=%2Fcloud'
    );
    const contextAuth = await requestAuth.getCloudContextAuth();
    await requestAuth.getCloudRequestAuth();
    await requestAuth.getCloudUserOrRedirect('/users/sign_in?callbackPath=%2Fcloud%2Fchat');

    expect(pageUser).toBe(user);
    expect(contextAuth.resolvedAuth).toBe(auth);
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockUserOrRedirect).toHaveBeenCalledTimes(2);
  });

  it('runs a fresh auth read after the render cache resets', async () => {
    const firstAuth = { user: activeUser('user-1'), authFailedResponse: null };
    const secondAuth = { user: activeUser('user-2'), authFailedResponse: null };
    mockGetUserFromAuth.mockResolvedValueOnce(firstAuth).mockResolvedValueOnce(secondAuth);

    const first = await requestAuth.getCloudRequestAuth();
    resetRenderCache();
    const second = await requestAuth.getCloudRequestAuth();

    expect(first).toBe(firstAuth);
    expect(second).toBe(secondAuth);
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(2);
  });

  it('does not pass a blocked account as resolved auth to context consumers', async () => {
    const blocked = { id: 'blocked-user', blocked_at: new Date(), blocked_reason: null } as never;
    mockGetUserFromAuth.mockResolvedValue({ user: blocked, authFailedResponse: null });
    mockUserOrRedirect.mockResolvedValue(blocked);

    const contextAuth = await requestAuth.getCloudContextAuth();
    await requestAuth.getCloudUserOrRedirect('/users/sign_in');

    expect(contextAuth.requestHeaders).toBeInstanceOf(Headers);
    expect(contextAuth.resolvedAuth).toBeUndefined();
    expect(mockUserOrRedirect).toHaveBeenCalledWith(
      expect.objectContaining({ user: blocked }),
      '/users/sign_in',
      expect.objectContaining({ requestHeaders: expect.any(Headers) })
    );
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
  });

  it('clones a failed auth response before each caller reuses it', async () => {
    const original = NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: original });
    mockUserOrRedirect.mockResolvedValue(activeUser());

    const first = await requestAuth.getCloudContextAuth();
    const second = await requestAuth.getCloudContextAuth();
    const firstAuth = first.resolvedAuth as Extract<GetAuthResponse, { user: null }>;
    const secondAuth = second.resolvedAuth as Extract<GetAuthResponse, { user: null }>;

    expect(firstAuth.authFailedResponse).not.toBe(original);
    expect(secondAuth.authFailedResponse).not.toBe(original);
    expect(secondAuth.authFailedResponse).not.toBe(firstAuth.authFailedResponse);
    expect(await firstAuth.authFailedResponse.text()).toBe('{"error":"Unauthorized"}');
    expect(secondAuth.authFailedResponse.bodyUsed).toBe(false);
    expect(await secondAuth.authFailedResponse.text()).toBe('{"error":"Unauthorized"}');

    await requestAuth.getCloudUserOrRedirect('/users/sign_in');
    const redirectedAuth = mockUserOrRedirect.mock.calls[0]?.[0] as Extract<
      GetAuthResponse,
      { user: null }
    >;
    expect(redirectedAuth.authFailedResponse).not.toBe(original);
    expect(await redirectedAuth.authFailedResponse.text()).toBe('{"error":"Unauthorized"}');
  });
});
