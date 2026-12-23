import { beforeEach, describe, expect, it } from '@jest/globals';
import React from 'react';
import { createTRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import { getUserFromAuth, userOrRedirect } from '@kilocode/web-shared/lib/user/server';
import { PrefetchedOrganizations } from '@/app/(app)/components/PrefetchedOrganizations';
import { PrefetchedCloudSidebar } from '@/components/cloud-agent-next/server/PrefetchedCloudSidebar';
import OrgCloudAgentLayout from './layout';
import OrganizationCloudPage from './page';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

let mockRequestHeaders = new Headers({ 'x-pathname': '/organizations/org-1/cloud' });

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

jest.mock('next/headers', () => ({ headers: async () => mockRequestHeaders }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: jest.fn(),
  userOrRedirect: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({ createTRPCContext: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
    organizations: {
      list: { queryOptions: () => ({ queryKey: ['organizations'], queryFn: async () => [] }) },
    },
    cliSessionsV2: {
      list: {
        queryOptions: () => ({ queryKey: ['list'], queryFn: async () => ({ cliSessions: [] }) }),
      },
      listWorkspaces: {
        infiniteQueryOptions: () => ({
          queryKey: ['workspaces'],
          initialPageParam: undefined,
          queryFn: async () => ({ workspaces: [], nextCursor: null }),
        }),
      },
    },
    workspaceFolders: {
      list: {
        queryOptions: () => ({ queryKey: ['folders'], queryFn: async () => ({ folders: [] }) }),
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
  readSidebarPreferences: jest.fn(async () => null),
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: ({
    render,
  }: {
    render: (props: {
      organization: { id: string };
      role: string;
      isGlobalAdmin: boolean;
      auth: object;
    }) => unknown;
  }) => render({ organization: { id: 'org-1' }, role: 'member', isGlobalAdmin: false, auth: {} }),
}));
jest.mock('@/components/cloud-agent-next/NewSessionPanel', () => ({ NewSessionPanel: () => null }));

const mockReact = jest.requireMock('react') as {
  __beginServerRender: () => void;
  __endServerRender: () => void;
};
const mockedGetUserFromAuth = jest.mocked(getUserFromAuth);
const mockedUserOrRedirect = jest.mocked(userOrRedirect);
const mockedCreateTRPCContext = jest.mocked(createTRPCContext);

const user = { id: 'user-1', blocked_at: null, blocked_reason: null };
const signedIn = {
  user,
  authFailedResponse: null,
} as unknown as Awaited<ReturnType<typeof getUserFromAuth>>;
const blocked = {
  user: { id: 'user-1', blocked_at: '2026-01-01T00:00:00.000Z', blocked_reason: null },
  authFailedResponse: null,
} as unknown as Awaited<ReturnType<typeof getUserFromAuth>>;

async function inServerRender<T>(run: () => Promise<T>): Promise<T> {
  mockReact.__beginServerRender();
  try {
    return await run();
  } finally {
    mockReact.__endServerRender();
  }
}

beforeEach(() => {
  mockRequestHeaders = new Headers({ 'x-pathname': '/organizations/org-1/cloud' });
  jest.clearAllMocks();
  mockedGetUserFromAuth.mockResolvedValue(signedIn);
  mockedUserOrRedirect.mockImplementation(async auth => {
    if (auth.user === null) throw new Error('redirect:/users/sign_in');
    if (auth.user.blocked_at) throw new Error('redirect:/account-blocked');
    return auth.user;
  });
  mockedCreateTRPCContext.mockResolvedValue({ user } as never);
});

describe('cloud agent server render auth sharing', () => {
  it('collapses the layout, page, sidebar and organizations prefetch to one auth read', async () => {
    await inServerRender(async () => {
      const layout = await OrgCloudAgentLayout({
        children: React.createElement('div', null, 'PAGE_CONTENT'),
        params: Promise.resolve({ id: 'org-1' }),
      });
      const page = await OrganizationCloudPage({ params: Promise.resolve({ id: 'org-1' }) });
      await PrefetchedCloudSidebar({
        userId: user.id,
        organizationId: 'org-1',
        updatedSince: '2026-01-01T00:00:00.000Z',
        preferences: null,
        children: null,
      });
      await PrefetchedOrganizations({ children: React.createElement('span', null, 'SHELL') });

      expect(layout).toBeDefined();
      expect(page).toBeDefined();
    });

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders: mockRequestHeaders,
    });
    expect(mockedCreateTRPCContext).toHaveBeenCalledTimes(2);
    for (const [options] of mockedCreateTRPCContext.mock.calls) {
      expect(options).toMatchObject({
        headersList: mockRequestHeaders,
        resolvedAuth: signedIn,
      });
    }
    expect(mockedUserOrRedirect).toHaveBeenCalledWith(
      signedIn,
      '/users/sign_in?callbackPath=%2Forganizations%2Forg-1%2Fcloud',
      { requestHeaders: mockRequestHeaders }
    );
  });

  it('logs out through the organization callback path when signed out', async () => {
    mockedGetUserFromAuth.mockResolvedValue({
      user: null,
      authFailedResponse: new Response(null, { status: 401 }),
    } as unknown as Awaited<ReturnType<typeof getUserFromAuth>>);
    mockedUserOrRedirect.mockRejectedValue(new Error('redirect:sign-in'));

    await expect(
      inServerRender(() => OrganizationCloudPage({ params: Promise.resolve({ id: 'org-1' }) }))
    ).rejects.toThrow('redirect:sign-in');

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockedUserOrRedirect).toHaveBeenCalledWith(
      expect.objectContaining({ user: null }),
      '/users/sign_in?callbackPath=%2Forganizations%2Forg-1%2Fcloud',
      { requestHeaders: mockRequestHeaders }
    );
  });

  it('redirects a blocked account instead of rendering the layout', async () => {
    mockedGetUserFromAuth.mockResolvedValue(blocked);

    await expect(
      inServerRender(() =>
        OrgCloudAgentLayout({
          children: null,
          params: Promise.resolve({ id: 'org-1' }),
        })
      )
    ).rejects.toThrow('redirect:/account-blocked');

    expect(mockedGetUserFromAuth).toHaveBeenCalledTimes(1);
  });
});
