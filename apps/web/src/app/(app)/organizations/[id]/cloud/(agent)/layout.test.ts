import React from 'react';
import { jest } from '@jest/globals';
import { describeCloudAgentLayout } from '@/tests/helpers/cloud-agent-layout.helper';

const mockGetServerComponentUserOrRedirect =
  jest.fn<(url?: string) => Promise<{ auth: { user: { id: string } }; user: { id: string } }>>();
const mockReadSidebarPreferences = jest.fn<(userId: string) => Promise<unknown>>();
const mockCreateTRPCContext = jest.fn<(args?: unknown) => Promise<unknown>>();

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('@/components/cloud-agent-next/server/read-sidebar-preferences', () => ({
  readSidebarPreferences: mockReadSidebarPreferences,
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: (opts?: unknown) => mockCreateTRPCContext(opts),
}));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: () => ({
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
          queryFn: async () => ({
            workspaces: [],
            workspaceOrder: 'manual',
            nextCursor: null,
            truncated: false,
            destinationTotals: {},
          }),
        }),
      },
    },
    workspaceFolders: {
      list: {
        queryOptions: () => ({
          queryKey: ['folders'],
          queryFn: async () => ({ folders: [] }),
        }),
      },
    },
  }),
}));
jest.mock('@/components/cloud-agent-next/CloudAgentProvider', () => ({
  CloudAgentProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
jest.mock('@/components/cloud-agent-next/CloudSidebarLayout', () => ({
  CloudSidebarLayout: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

describeCloudAgentLayout('OrgCloudAgentLayout', {
  loadLayout: async () => (await import('./layout')).default,
  layoutProps: children => ({ children, params: Promise.resolve({ id: 'org-1' }) }),
  mocks: {
    getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
    readSidebarPreferences: mockReadSidebarPreferences,
    createTRPCContext: mockCreateTRPCContext,
  },
});
