import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { NextResponse } from 'next/server';
import type { User } from '@kilocode/db/schema';
import type { GetAuthResponse, getUserFromAuth } from '@kilocode/web-shared/lib/user/server';

jest.mock('react', () => {
  const actual = jest.requireActual('react') as Record<string, unknown>;
  let scope: Map<unknown, Map<string, unknown>> | null = null;
  return {
    ...actual,
    cache(fn: (...args: unknown[]) => unknown) {
      return (...args: unknown[]) => {
        const activeScope = scope;
        if (!activeScope) return fn(...args);
        let entries = activeScope.get(fn);
        if (!entries) {
          entries = new Map();
          activeScope.set(fn, entries);
        }
        const key = JSON.stringify(args);
        if (!entries.has(key)) entries.set(key, fn(...args));
        return entries.get(key);
      };
    },
    __beginServerRender() {
      scope = new Map();
    },
    __endServerRender() {
      scope = null;
    },
  };
});

let mockRequestHeaders = new Headers();
jest.mock('next/headers', () => ({ headers: async () => mockRequestHeaders }));

const mockGetUserFromAuth = jest.fn<typeof getUserFromAuth>();
const mockUserOrRedirect =
  jest.fn<
    (auth: GetAuthResponse, url: string, options?: { requestHeaders?: Headers }) => Promise<User>
  >();
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (...args: unknown[]) =>
    mockGetUserFromAuth(...(args as Parameters<typeof getUserFromAuth>)),
  userOrRedirect: (...args: unknown[]) =>
    mockUserOrRedirect(...(args as Parameters<typeof mockUserOrRedirect>)),
}));

import type * as ServerComponentAuth from './server-component-auth';

let createServerComponentTRPCContext: typeof ServerComponentAuth.createServerComponentTRPCContext;
let getServerComponentAuth: typeof ServerComponentAuth.getServerComponentAuth;
let getServerComponentUserOrRedirect: typeof ServerComponentAuth.getServerComponentUserOrRedirect;

beforeAll(async () => {
  ({ createServerComponentTRPCContext, getServerComponentAuth, getServerComponentUserOrRedirect } =
    await import('./server-component-auth'));
});

const mockReact = jest.requireMock('react') as {
  __beginServerRender: () => void;
  __endServerRender: () => void;
};

async function inServerRender<T>(run: () => Promise<T>): Promise<T> {
  mockReact.__beginServerRender();
  try {
    return await run();
  } finally {
    mockReact.__endServerRender();
  }
}

function testUser(overrides: Partial<User> = {}): User {
  return { id: 'user-1', blocked_at: null, blocked_reason: null, ...overrides } as User;
}

function signedInAuth(user: User): GetAuthResponse {
  return { user, authFailedResponse: null } as GetAuthResponse;
}

function refusedAuth(): GetAuthResponse {
  return {
    user: null,
    authFailedResponse: NextResponse.json({ error: 'Access denied' }, { status: 403 }),
    authorizationRefused: true,
    refusalReason: 'account_blocked',
  } as GetAuthResponse;
}

beforeEach(() => {
  mockRequestHeaders = new Headers();
  mockGetUserFromAuth.mockReset();
  mockUserOrRedirect.mockReset();
  mockUserOrRedirect.mockImplementation(async (auth: GetAuthResponse) => {
    if (!auth.user) throw new Error('REDIRECT');
    return auth.user;
  });
});

describe('server component browser auth', () => {
  it('resolves browser auth once across layout, sidebar prefetch, and child page in one render', async () => {
    const user = testUser();
    mockGetUserFromAuth.mockResolvedValue(signedInAuth(user));

    await inServerRender(async () => {
      const layoutUser = await getServerComponentUserOrRedirect();
      const sidebarContext = await createServerComponentTRPCContext();
      const childContext = await createServerComponentTRPCContext();
      const directAuth = await getServerComponentAuth();

      expect(layoutUser).toBe(user);
      expect(sidebarContext.user).toBe(user);
      expect(childContext.user).toBe(user);
      expect(directAuth.user).toBe(user);
    });

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledWith(
      expect.objectContaining({
        adminOnly: false,
        DANGEROUS_allowBlockedUsers: true,
        requestHeaders: mockRequestHeaders,
      })
    );
  });

  it('runs a fresh browser auth read for every new server render', async () => {
    mockGetUserFromAuth.mockResolvedValue(signedInAuth(testUser()));

    await inServerRender(async () => {
      await getServerComponentAuth();
      await getServerComponentAuth();
    });
    await inServerRender(async () => {
      await getServerComponentUserOrRedirect();
    });

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(2);
  });

  it('keeps each caller redirect URL while sharing the auth read', async () => {
    const user = testUser();
    mockGetUserFromAuth.mockResolvedValue(signedInAuth(user));

    await inServerRender(async () => {
      await getServerComponentUserOrRedirect('/users/sign_in?callbackPath=%2Fcloud');
      await getServerComponentUserOrRedirect('/users/sign_in?callbackPath=%2Fcloud%2Fchat');
    });

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockUserOrRedirect).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ user }),
      '/users/sign_in?callbackPath=%2Fcloud',
      expect.objectContaining({ requestHeaders: mockRequestHeaders })
    );
    expect(mockUserOrRedirect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ user }),
      '/users/sign_in?callbackPath=%2Fcloud%2Fchat',
      expect.objectContaining({ requestHeaders: mockRequestHeaders })
    );
  });

  it('does not reuse auth for a blocked account in a tRPC context', async () => {
    const blocked = testUser({ blocked_at: new Date().toISOString() });
    mockGetUserFromAuth
      .mockResolvedValueOnce(signedInAuth(blocked))
      .mockResolvedValueOnce(refusedAuth());

    const error = await inServerRender(async () =>
      createServerComponentTRPCContext().then(
        () => {
          throw new Error('Expected a blocked account to be refused');
        },
        (rejection: unknown) => rejection
      )
    );

    expect(error).toBeInstanceOf(TRPCError);
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(2);
    const freshCall = mockGetUserFromAuth.mock.calls[1]?.[0] as unknown as Record<string, unknown>;
    expect(freshCall).toEqual(
      expect.objectContaining({ adminOnly: false, allowRefusedAccountSelfCleanup: false })
    );
    expect(freshCall).not.toHaveProperty('DANGEROUS_allowBlockedUsers');
  });
});
