import React, { type ReactNode } from 'react';
import type { User } from '@kilocode/db/schema';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const mockGetUserFromAuthOrRedirect = jest.fn<Promise<User>, []>();
const mockGetServerComponentUserOrRedirect = jest.fn<
  Promise<{ auth: Record<string, unknown>; user: User }>,
  []
>();
const mockHeaders = jest.fn<Promise<Headers>, []>();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: () => mockGetUserFromAuthOrRedirect(),
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: () => mockGetServerComponentUserOrRedirect(),
}));

jest.mock('next/headers', () => ({ headers: mockHeaders }));

jest.mock('@/components/usage-analytics/UsageAnalyticsDashboard', () => ({
  UsageAnalyticsDashboard: () => null,
}));

jest.mock('@/components/organizations/request-logs/RequestLogsPage', () => ({
  RequestLogsPage: () => null,
}));

jest.mock('@/components/security-agent/SecurityAgentContext', () => ({
  SecurityAgentProvider: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('@/components/security-agent/PrefetchedSecurityAgentProvider', () => ({
  PrefetchedSecurityAgentProvider: ({ children }: { children: ReactNode }) => children,
}));

jest.mock('@/components/security-agent/SecurityAgentLayout', () => ({
  SecurityAgentLayout: ({ children }: { children: ReactNode }) => children,
}));

type ProtectedRouteEntry = {
  route: string;
  render: () => Promise<ReactNode>;
  authMode: 'cached' | 'uncached';
};

async function renderSecurityAgentLayout(): Promise<ReactNode> {
  const { default: SecurityAgentRootLayout } = await import('@/app/(app)/security-agent/layout');
  return SecurityAgentRootLayout({ children: 'security agent content' });
}

const protectedRouteEntries: ProtectedRouteEntry[] = [
  {
    route: '/usage',
    authMode: 'cached',
    render: async () => {
      const { default: UsagePage } = await import('@/app/(app)/usage/page');
      return UsagePage();
    },
  },
  {
    route: '/request-logs',
    authMode: 'uncached',
    render: async () => {
      const { default: RequestLogsPage } = await import('@/app/(app)/request-logs/page');
      return RequestLogsPage();
    },
  },
  {
    route: '/security-agent/config',
    authMode: 'cached',
    render: renderSecurityAgentLayout,
  },
  {
    route: '/security-agent/audit-report',
    authMode: 'cached',
    render: renderSecurityAgentLayout,
  },
];

describe('protected app routes', () => {
  const redirectSentinel = new Error('NEXT_REDIRECT');

  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue(new Headers());
  });

  it.each(protectedRouteEntries)('checks authentication before rendering $route', async entry => {
    mockGetUserFromAuthOrRedirect.mockResolvedValue(defineTestUser());
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: {},
      user: defineTestUser(),
    });

    await expect(entry.render()).resolves.toBeDefined();
    if (entry.authMode === 'cached') {
      expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
      expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
    } else {
      expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
      expect(mockGetServerComponentUserOrRedirect).not.toHaveBeenCalled();
    }
  });

  it.each(protectedRouteEntries)(
    'propagates the unauthenticated redirect for $route',
    async entry => {
      mockGetUserFromAuthOrRedirect.mockRejectedValue(redirectSentinel);
      mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);

      await expect(entry.render()).rejects.toBe(redirectSentinel);
      if (entry.authMode === 'cached') {
        expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
        expect(mockGetUserFromAuthOrRedirect).not.toHaveBeenCalled();
      } else {
        expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledTimes(1);
        expect(mockGetServerComponentUserOrRedirect).not.toHaveBeenCalled();
      }
    }
  );
});
