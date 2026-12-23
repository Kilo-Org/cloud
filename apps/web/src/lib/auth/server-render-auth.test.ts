import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { NextResponse } from 'next/server';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  getUserFromAuth,
  userOrRedirect,
  type GetAuthResponse,
} from '@kilocode/web-shared/lib/user/server';
import {
  getServerRenderAuth,
  getServerRenderTRPCContext,
  getServerRenderUserOrRedirect,
} from './server-render-auth';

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

let mockRequestHeaders = new Headers({ 'x-pathname': '/cloud' });
jest.mock('next/headers', () => ({ headers: async () => mockRequestHeaders }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
  userOrRedirect: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({ createTRPCContext: jest.fn() }));

const mockReact = jest.requireMock('react') as {
  __beginServerRender: () => void;
  __endServerRender: () => void;
};
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedUserOrRedirect = jest.mocked(userOrRedirect);
const mockedCreateTRPCContext = jest.mocked(createTRPCContext);

const user = { id: 'user-1', blocked_at: null, blocked_reason: null } as never;
const signedIn = { user, authFailedResponse: null } as unknown as GetAuthResponse;
const blocked = {
  user: { id: 'user-1', blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null },
  authFailedResponse: null,
} as unknown as GetAuthResponse;

async function inServerRender<T>(run: () => Promise<T>): Promise<T> {
  mockReact.__beginServerRender();
  try {
    return await run();
  } finally {
    mockReact.__endServerRender();
  }
}

beforeEach(() => {
  mockRequestHeaders = new Headers({ 'x-pathname': '/cloud' });
  jest.clearAllMocks();
  mockedGetUserFromAuth.mockResolvedValue(signedIn);
  mockedUserOrRedirect.mockImplementation(async auth => {
    if (auth.user === null) throw new Error('redirect:/users/sign_in');
    return auth.user;
  });
  mockedCreateTRPCContext.mockResolvedValue({ user } as never);
});

afterEach(() => {
  jest.clearAllMocks();
});

describe('request-scoped server render auth', () => {
  it('runs one auth read per render across serial and concurrent helpers', async () => {
    const auth = await inServerRender(async () => {
      const redirected = await getServerRenderUserOrRedirect('/users/sign_in?callbackPath=/cloud');
      const strict = await getServerRenderAuth();
      const [context, concurrent] = await Promise.all([
        getServerRenderTRPCContext(),
        getServerRenderAuth(),
      ]);

      expect(redirected).toBe(user);
      expect(strict).toEqual(signedIn);
      expect(context).toEqual({ user });
      expect(concurrent).toEqual(signedIn);
      return strict;
    });

    expect(auth).toEqual(signedIn);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders: mockRequestHeaders,
    });
    expect(mockedUserOrRedirect).toHaveBeenCalledWith(
      signedIn,
      '/users/sign_in?callbackPath=/cloud',
      { requestHeaders: mockRequestHeaders }
    );
    expect(mockedCreateTRPCContext).toHaveBeenCalledWith({
      headersList: mockRequestHeaders,
      resolvedAuth: signedIn,
    });
  });

  it('starts a fresh auth read for the next server render', async () => {
    await inServerRender(() => getServerRenderAuth());
    await inServerRender(() => getServerRenderAuth());

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
  });

  it('redirects a signed-out caller with its own callback path, reusing the failed read', async () => {
    const failed = {
      user: null,
      authFailedResponse: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }),
    } as GetAuthResponse;
    mockedGetUserFromAuth.mockResolvedValue(failed);
    mockedUserOrRedirect.mockRejectedValue(new Error('redirect:callback'));

    await expect(
      inServerRender(() => getServerRenderUserOrRedirect('/users/sign_in?callbackPath=/cloud/chat'))
    ).rejects.toThrow('redirect:callback');

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedUserOrRedirect).toHaveBeenCalledWith(
      expect.objectContaining({ user: null }),
      '/users/sign_in?callbackPath=/cloud/chat',
      { requestHeaders: mockRequestHeaders }
    );
    expect(mockedUserOrRedirect.mock.calls[0]?.[0].authFailedResponse).not.toBe(
      failed.authFailedResponse
    );
  });

  it('falls back to the strict refusal for a blocked account', async () => {
    const strictRefusal = {
      user: null,
      authFailedResponse: NextResponse.json({ error: 'Access denied (R1)' }, { status: 403 }),
      authorizationRefused: true,
      refusalReason: 'account_blocked',
    } as GetAuthResponse;
    mockedGetUserFromAuth.mockResolvedValueOnce(blocked).mockResolvedValueOnce(strictRefusal);

    const auth = await inServerRender(() => getServerRenderAuth());

    expect(auth).toBe(strictRefusal);
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(2);
    expect(mockedGetUserFromAuth).toHaveBeenNthCalledWith(1, {
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders: mockRequestHeaders,
    });
    expect(mockedGetUserFromAuth).toHaveBeenNthCalledWith(2, {
      adminOnly: false,
      requestHeaders: mockRequestHeaders,
    });
  });

  it('hands a blocked account to userOrRedirect instead of admitting it', async () => {
    mockedGetUserFromAuth.mockResolvedValue(blocked);
    mockedUserOrRedirect.mockRejectedValue(new Error('redirect:/account-blocked'));

    await expect(inServerRender(() => getServerRenderUserOrRedirect())).rejects.toThrow(
      'redirect:/account-blocked'
    );

    expect(mockedUserOrRedirect).toHaveBeenCalledWith(
      expect.objectContaining({ user: blocked.user }),
      '/users/sign_in',
      { requestHeaders: mockRequestHeaders }
    );
    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
  });

  it('clones a failed response for each strict consumer', async () => {
    const failed = {
      user: null,
      authFailedResponse: new NextResponse('Access denied', {
        status: 403,
        headers: { 'x-refusal': 'account_blocked' },
      }),
    } as GetAuthResponse;
    mockedGetUserFromAuth.mockResolvedValue(failed);

    const [first, second] = await inServerRender(() =>
      Promise.all([getServerRenderAuth(), getServerRenderAuth()])
    );

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(first.user).toBeNull();
    expect(second.user).toBeNull();
    if (first.user !== null || second.user !== null) throw new Error('expected refusals');
    expect(first.authFailedResponse).not.toBe(second.authFailedResponse);
    expect(first.authFailedResponse).not.toBe(failed.authFailedResponse);
    expect(first.authFailedResponse.headers.get('x-refusal')).toBe('account_blocked');
    expect(second.authFailedResponse.headers.get('x-refusal')).toBe('account_blocked');
    await expect(first.authFailedResponse.text()).resolves.toBe('Access denied');
    await expect(second.authFailedResponse.text()).resolves.toBe('Access denied');
  });
});
