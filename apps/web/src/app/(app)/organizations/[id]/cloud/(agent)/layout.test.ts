import React from 'react';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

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
  createTRPCContext: (...args: unknown[]) => mockCreateTRPCContext(...args),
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

type ElementProps = {
  children?: React.ReactNode;
  resolvedAuth?: unknown;
} & Record<string, unknown>;
type Element = React.ReactElement<ElementProps>;

function collectElements(node: React.ReactNode): Element[] {
  if (!React.isValidElement<ElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

describe('OrgCloudAgentLayout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: { user: { id: 'user-1' } },
      user: { id: 'user-1' },
    });
    mockReadSidebarPreferences.mockResolvedValue(null);
    mockCreateTRPCContext.mockResolvedValue({});
  });

  it('resolves request auth once and forwards it to the prefetched sidebar', async () => {
    const { PrefetchedCloudSidebar } =
      await import('@/components/cloud-agent-next/server/PrefetchedCloudSidebar');
    const { default: OrgCloudAgentLayout } = await import('./layout');
    const tree = await OrgCloudAgentLayout({
      children: null,
      params: Promise.resolve({ id: 'org-1' }),
    });

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    const sidebar = collectElements(tree).find(element => element.type === PrefetchedCloudSidebar);
    if (!sidebar) throw new Error('missing PrefetchedCloudSidebar');
    const resolvedAuth = { user: { id: 'user-1' } };
    expect(sidebar.props.resolvedAuth).toEqual(resolvedAuth);

    await (sidebar.type as unknown as (props: ElementProps) => Promise<React.ReactNode>)(
      sidebar.props
    );

    expect(mockCreateTRPCContext).toHaveBeenCalledWith({
      resolvedAuth: sidebar.props.resolvedAuth,
    });
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
  });
});
