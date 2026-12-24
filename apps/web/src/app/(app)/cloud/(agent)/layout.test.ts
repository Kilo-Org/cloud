import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import type CloudAgentLayoutDefault from './layout';
import type { ReactElement, ReactNode } from 'react';

Object.assign(globalThis, { React });

type TestAuth = {
  user: { id: string } | null;
  authFailedResponse: unknown;
  refusalReason?: string;
};

const mockGetUserFromAuth = jest.fn<(opts?: { adminOnly?: boolean }) => Promise<TestAuth>>();
const mockUserOrRedirect = jest.fn(async (auth: TestAuth, loggedOutRedirectUrl: string) => {
  if (!auth.user) throw new Error(`NEXT_REDIRECT:${loggedOutRedirectUrl}`);
  return auth.user;
});
const mockGetUserFromAuthOrRedirect = jest.fn(async () => {
  const auth = await mockGetUserFromAuth({ adminOnly: false });
  return auth.user;
});
const mockCreateTRPCContext = jest.fn<
  (opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>
>(async () => ({}));
const mockReadSidebarPreferences = jest.fn<(userId: string) => Promise<unknown>>(async () => null);

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: (opts?: { adminOnly?: boolean }) => mockGetUserFromAuth(opts),
  userOrRedirect: (auth: TestAuth, url: string) => mockUserOrRedirect(auth, url),
  getUserFromAuthOrRedirect: () => mockGetUserFromAuthOrRedirect(),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: { resolvedAuth?: unknown }) => mockCreateTRPCContext(opts),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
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
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    workspaceFolders: {
      list: {
        queryOptions: () => ({
          queryKey: ['folders'],
          queryFn: async () => ({ folders: [] }),
        }),
      },
    },
    cliSessionsV2: {
      list: {
        queryOptions: () => ({
          queryKey: ['list'],
          queryFn: async () => ({ cliSessions: [] }),
        }),
      },
      listWorkspaces: {
        infiniteQueryOptions: () => ({
          queryKey: ['workspaces'],
          initialPageParam: undefined,
          queryFn: async () => ({ workspaces: [], nextCursor: null }),
        }),
      },
    },
  }),
}));
jest.mock('@/components/cloud-agent-next/CloudAgentProvider', () => ({
  CloudAgentProvider: ({ children }: { children: unknown }) => children,
}));
jest.mock('@/components/cloud-agent-next/CloudSidebarLayout', () => ({
  CloudSidebarLayout: ({ children }: { children: unknown }) => children,
}));
jest.mock('@/components/cloud-agent-next/server/read-sidebar-preferences', () => ({
  readSidebarPreferences: (userId: string) => mockReadSidebarPreferences(userId),
}));

const mockReact = jest.requireMock('react') as {
  __beginServerRender: () => void;
  __endServerRender: () => void;
};
let CloudAgentLayout!: typeof CloudAgentLayoutDefault;

async function inServerRender<T>(run: () => Promise<T>): Promise<T> {
  mockReact.__beginServerRender();
  try {
    return await run();
  } finally {
    mockReact.__endServerRender();
  }
}

async function renderLayoutAndSidebar(children: ReactNode = null): Promise<void> {
  const tree = (await CloudAgentLayout({ children })) as ReactElement<{
    children: ReactElement<Record<string, unknown>>;
  }>;
  const sidebar = (tree.type as (props: unknown) => ReactNode)(tree.props) as ReactElement<
    Record<string, unknown>
  >;
  await (sidebar.type as (props: unknown) => Promise<unknown>)(sidebar.props);
}

const auth = {
  user: { id: 'synthetic-user' },
  authFailedResponse: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserFromAuth.mockResolvedValue(auth);
  mockGetUserFromAuthOrRedirect.mockImplementation(async () => {
    await mockGetUserFromAuth({ adminOnly: false });
    return auth.user;
  });
  mockCreateTRPCContext.mockImplementation(async opts => {
    if (!opts?.resolvedAuth) await mockGetUserFromAuth({ adminOnly: false });
    return {};
  });
  mockReadSidebarPreferences.mockResolvedValue(null);
});

beforeAll(async () => {
  ({ default: CloudAgentLayout } = await import('./layout'));
});

describe('CloudAgentLayout auth sharing', () => {
  it('resolves browser auth once per render and forwards it to sidebar prefetch', async () => {
    await inServerRender(() => renderLayoutAndSidebar());

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledWith({ adminOnly: false });
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: auth });
  });

  it('runs a fresh auth lookup for each server render', async () => {
    await inServerRender(() => renderLayoutAndSidebar());
    await inServerRender(() => renderLayoutAndSidebar());

    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(2);
  });

  it('redirects blocked accounts to the blocked page', async () => {
    mockGetUserFromAuth.mockResolvedValue({
      user: null,
      refusalReason: 'account_blocked',
      authFailedResponse: null,
    });

    await expect(inServerRender(() => renderLayoutAndSidebar())).rejects.toThrow(
      'NEXT_REDIRECT:/account-blocked'
    );
  });

  it('redirects signed-out visitors to sign in', async () => {
    mockGetUserFromAuth.mockResolvedValue({ user: null, authFailedResponse: null });

    await expect(inServerRender(() => renderLayoutAndSidebar())).rejects.toThrow(
      'NEXT_REDIRECT:/users/sign_in'
    );
  });
});
