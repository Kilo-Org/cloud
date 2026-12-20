/* eslint-disable max-lines -- One mounted suite drives the connection audit's gates, list states, filters, approval action and member sheet states. */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationMcpConnectionsScreen } from '@/components/organization/mcp-connections-screen';
import { i18n } from '@/i18n';
import { type McpConnection } from '@/lib/organization/mcp-guardrails';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type UserRow = {
  userId: string;
  name: string | null;
  email: string | null;
  client: string;
  decision: 'allowed' | 'denied';
  connects: number;
  lastSeenAt: string;
};

type Filters = { decision?: 'allowed' | 'denied'; client?: string };

const h = vi.hoisted(() => {
  const boundary: {
    isResolving: boolean;
    organizationId: string | null;
    org: { organizationId: string; organizationName: string } | null;
    role: string | null;
  } = {
    isResolving: false,
    organizationId: 'org-1',
    org: { organizationId: 'org-1', organizationName: 'Aarav Labs' },
    role: 'owner',
  };
  const membershipData: { settings: { kilo_encrypt: boolean } } | null = {
    settings: { kilo_encrypt: true },
  };
  const connectionFilters: Filters = {};
  return {
    approve: {
      isPending: false,
      mutate: vi.fn<(input: { organizationId: string; identityKey: string }) => void>(),
      variables: undefined as { identityKey?: string } | undefined,
    },
    boundary,
    connectionEnabled: false,
    connectionFilters,
    connections: [] as McpConnection[],
    connectionsQuery: {
      fetchNextPage: vi.fn<() => void>(),
      isError: false,
      isFetchNextPageError: false,
      isFetching: false,
      isFetchingNextPage: false,
      isPending: false,
      refetch: vi.fn<() => void>(),
    },
    hasMore: false,
    membership: {
      data: membershipData,
      isError: false,
      isFetching: false,
      refetch: vi.fn<() => void>(),
    },
    openExternal: vi.fn<(url: string, options?: unknown) => void>(),
    usersArgs: null as { identityKey: string | null; enabled: boolean; filters: Filters } | null,
    usersQuery: {
      data: undefined as { users: UserRow[] } | undefined,
      isError: false,
      isFetching: false,
      isPending: false,
      refetch: vi.fn<() => void>(),
    },
  };
});

vi.mock('react-native', () => ({ ScrollView: 'ScrollView', View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ bottom: 0, left: 0, right: 0, top: 0 }),
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => h.boundary,
  useOrgWithMembers: () => h.membership,
}));
vi.mock('@/lib/hooks/use-org-mcp-guardrails-queries', () => ({
  useOrgMcpConnections: (_organizationId: string | null, filters: Filters, enabled: boolean) => {
    h.connectionFilters = filters;
    h.connectionEnabled = enabled;
    return { connections: h.connections, hasMore: h.hasMore, query: h.connectionsQuery };
  },
  useApproveOrgMcpConnection: () => h.approve,
  useOrgMcpConnectionUsers: (options: {
    organizationId: string | null;
    identityKey: string | null;
    filters: Filters;
    enabled: boolean;
  }) => {
    h.usersArgs = {
      enabled: options.enabled,
      filters: options.filters,
      identityKey: options.identityKey,
    };
    return h.usersQuery;
  },
}));
vi.mock('@/lib/external-link', () => ({ openExternalUrl: h.openExternal }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#666', primary: '#0f0' }),
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: 'PermissionDenied',
}));
vi.mock('@/components/organization/settings-form-sections', () => ({
  SettingsValueRow: 'SettingsValueRow',
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/ui/activity-indicator', () => ({
  ActivityIndicator: 'ActivityIndicator',
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  Check: 'Check',
  Lock: 'Lock',
  Mail: 'Mail',
  Plug: 'Plug',
  SearchX: 'SearchX',
  Users: 'Users',
}));
vi.mock('@/components/ui/menu-sheet', () => ({ MenuSheet: 'MenuSheet' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/row-trailing', () => ({ RowIconAction: 'RowIconAction' }));
vi.mock('@/components/ui/segmented-control', () => ({
  SEGMENTED_FRAME_HEIGHT_CLASS: 'min-h-14',
  SegmentedControl: 'SegmentedControl',
}));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/sheet', () => ({
  Sheet: (props: { visible: boolean; onClose: () => void; children?: ReactNode }) =>
    props.visible ? createElement('Sheet', { onClose: props.onClose }, props.children) : null,
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/row-frame', () => ({
  RowFrame: (props: {
    title?: string;
    footer?: unknown;
    trailing?: { kind?: string; nodes?: readonly unknown[] };
  }) =>
    createElement(
      'RowFrame',
      { title: props.title, trailing: props.trailing },
      props.footer as ReactNode,
      ...((props.trailing?.kind === 'nodes' ? props.trailing.nodes : []) as ReactNode[])
    ),
}));

const DENIED_UNLISTED: McpConnection = {
  identityKey: 'npm:@acme/mcp-toolkit',
  target: { kind: 'package', ecosystem: 'npm', identifier: '@acme/mcp-toolkit' },
  serverName: 'Acme Toolkit',
  clients: ['cli'],
  allowedUsers: 0,
  deniedUsers: 2,
  lastSeenAt: '2026-12-19T09:05:00.000Z',
  isOnAllowedList: false,
};

const LISTED_DENIED: McpConnection = {
  identityKey: 'npm:@modelcontextprotocol/server-github',
  target: {
    kind: 'package',
    ecosystem: 'npm',
    identifier: '@modelcontextprotocol/server-github',
  },
  serverName: 'GitHub MCP',
  clients: ['vscode'],
  allowedUsers: 3,
  deniedUsers: 1,
  lastSeenAt: '2026-12-18T14:30:00.000Z',
  isOnAllowedList: true,
};

const USER: UserRow = {
  userId: 'user-1',
  name: 'Aarav Patel',
  email: 'aarav@example.com',
  client: 'cli',
  decision: 'denied',
  connects: 4,
  lastSeenAt: '2026-12-19T09:05:00.000Z',
};

function hosts(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => String(node.type) === type);
}

function hostByLabel(root: ReactTestInstance, label: string): ReactTestInstance | undefined {
  return hosts(root, 'RowIconAction').find(node => node.props.label === label);
}

const unmounts: (() => void)[] = [];

async function mount(): Promise<ReactTestInstance> {
  const { renderer, unmount } = await renderWithProviders(
    createElement(OrganizationMcpConnectionsScreen)
  );
  unmounts.push(unmount);
  return renderer.root;
}

beforeEach(() => {
  h.approve.isPending = false;
  h.approve.mutate.mockReset();
  h.approve.variables = undefined;
  h.boundary.isResolving = false;
  h.boundary.organizationId = 'org-1';
  h.boundary.org = { organizationId: 'org-1', organizationName: 'Aarav Labs' };
  h.boundary.role = 'owner';
  h.connectionEnabled = false;
  h.connectionFilters = {};
  h.connections = [];
  h.connectionsQuery.fetchNextPage.mockReset();
  h.connectionsQuery.isError = false;
  h.connectionsQuery.isFetchNextPageError = false;
  h.connectionsQuery.isFetching = false;
  h.connectionsQuery.isFetchingNextPage = false;
  h.connectionsQuery.isPending = false;
  h.connectionsQuery.refetch.mockReset();
  h.hasMore = false;
  h.membership.data = { settings: { kilo_encrypt: true } };
  h.membership.isError = false;
  h.membership.isFetching = false;
  h.membership.refetch.mockReset();
  h.openExternal.mockReset();
  h.usersArgs = null;
  h.usersQuery.data = undefined;
  h.usersQuery.isError = false;
  h.usersQuery.isFetching = false;
  h.usersQuery.isPending = false;
  h.usersQuery.refetch.mockReset();
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }
});

describe('OrganizationMcpConnectionsScreen gates and states', () => {
  it('denies a member and keeps the read disabled', async () => {
    h.boundary.role = 'member';

    const root = await mount();

    expect(hosts(root, 'PermissionDenied')).toHaveLength(1);
    expect(hosts(root, 'PermissionDenied')[0]?.props.description).toBe(
      i18n.t('organizationGuardrails.permissionDenied')
    );
    expect(h.connectionEnabled).toBe(false);
  });

  it('shows row skeletons while the first connection page loads', async () => {
    h.connectionsQuery.isPending = true;

    const root = await mount();

    expect(h.connectionEnabled).toBe(true);
    expect(hosts(root, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(hosts(root, 'Sheet')).toEqual([]);
  });

  it('shows a retryable QueryError when the first page fails', async () => {
    h.connectionsQuery.isError = true;
    h.connectionsQuery.isFetching = true;

    const root = await mount();
    const error = hosts(root, 'QueryError')[0];
    if (error === undefined) {
      throw new Error('no QueryError rendered');
    }

    expect(error.props.message).toBe(i18n.t('organizationGuardrails.mcpConnections.loadError'));
    expect(error.props.isRetrying).toBe(true);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(h.connectionsQuery.refetch).toHaveBeenCalledTimes(1);
  });

  it('filters an empty list by decision and client', async () => {
    const root = await mount();

    expect(hosts(root, 'EmptyState')[0]?.props.title).toBe(
      i18n.t('organizationGuardrails.mcpConnections.emptyTitle')
    );
    const decision = hosts(root, 'SegmentedControl')[0];
    if (decision === undefined) {
      throw new Error('no decision filter rendered');
    }
    act(() => {
      (decision.props.onChange as (next: 'denied') => void)('denied');
    });
    expect(h.connectionFilters).toEqual({ decision: 'denied' });
    expect(hosts(root, 'EmptyState')[0]?.props.title).toBe(
      i18n.t('organizationGuardrails.mcpConnections.noMatchTitle')
    );

    const clientRow = hosts(root, 'SettingsValueRow')[0];
    act(() => {
      (clientRow?.props.onPress as (() => void) | undefined)?.();
    });
    const menu = hosts(root, 'MenuSheet')[0];
    if (menu === undefined) {
      throw new Error('no client filter menu rendered');
    }
    expect(menu.props.visible).toBe(true);
    act(() => {
      (menu.props.onSelect as (index: number) => void)(2);
    });
    expect(h.connectionFilters).toEqual({ client: 'cloud_agent', decision: 'denied' });
  });
});

describe('OrganizationMcpConnectionsScreen connections', () => {
  it('approves only a denied server missing from the allow list', async () => {
    h.connections = [DENIED_UNLISTED, LISTED_DENIED];
    h.hasMore = true;

    const root = await mount();
    const approveLabel = i18n.t('organizationGuardrails.mcpConnections.approveNamed', {
      name: 'Acme Toolkit',
    });
    const approve = hostByLabel(root, approveLabel);
    if (approve === undefined) {
      throw new Error('the denied unlisted server has no Approve action');
    }
    expect(
      hostByLabel(
        root,
        i18n.t('organizationGuardrails.mcpConnections.approveNamed', { name: 'GitHub MCP' })
      )
    ).toBeUndefined();

    act(() => {
      (approve.props.onPress as () => void)();
    });
    expect(h.approve.mutate).toHaveBeenCalledWith({
      identityKey: 'npm:@acme/mcp-toolkit',
      organizationId: 'org-1',
    });

    const loadMore = hosts(root, 'Button')[0];
    act(() => {
      (loadMore?.props.onPress as (() => void) | undefined)?.();
    });
    expect(h.connectionsQuery.fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it('opens the member sheet for a connection and lists its users', async () => {
    h.connections = [DENIED_UNLISTED];
    h.usersQuery.data = { users: [USER] };

    const root = await mount();
    const usersAction = hostByLabel(
      root,
      i18n.t('organizationGuardrails.mcpConnections.viewUsersLabel', { name: 'Acme Toolkit' })
    );
    if (usersAction === undefined) {
      throw new Error('the connection row has no Users action');
    }
    act(() => {
      (usersAction.props.onPress as () => void)();
    });

    expect(h.usersArgs).toEqual({
      enabled: true,
      filters: {},
      identityKey: 'npm:@acme/mcp-toolkit',
    });
    expect(hosts(root, 'Sheet')).toHaveLength(1);
    expect(hosts(root, 'SheetHeader')[0]?.props.title).toBe('Acme Toolkit');
    expect(hosts(root, 'RowFrame').some(node => node.props.title === 'Aarav Patel')).toBe(true);
  });

  it('keeps the sheet loading, empty and error states inside the sheet', async () => {
    h.connections = [DENIED_UNLISTED];
    h.usersQuery.isPending = true;

    let root = await mount();
    const openSheet = (current: ReactTestInstance) => {
      const action = hostByLabel(
        current,
        i18n.t('organizationGuardrails.mcpConnections.viewUsersLabel', { name: 'Acme Toolkit' })
      );
      act(() => {
        (action?.props.onPress as (() => void) | undefined)?.();
      });
    };
    openSheet(root);
    expect(hosts(root, 'Sheet').length).toBe(1);
    expect(hosts(root, 'RowSkeleton').length).toBeGreaterThan(0);

    for (const unmount of unmounts.splice(0)) {
      unmount();
    }
    h.usersQuery.isPending = false;
    h.usersQuery.data = { users: [] };
    root = await mount();
    openSheet(root);
    expect(
      hosts(root, 'EmptyState').some(
        node => node.props.title === i18n.t('organizationGuardrails.mcpConnections.usersEmptyTitle')
      )
    ).toBe(true);

    for (const unmount of unmounts.splice(0)) {
      unmount();
    }
    h.usersQuery.data = undefined;
    h.usersQuery.isError = true;
    h.usersQuery.isFetching = true;
    root = await mount();
    openSheet(root);
    const sheetError = hosts(root, 'QueryError')[0];
    expect(sheetError?.props.message).toBe(
      i18n.t('organizationGuardrails.mcpConnections.usersLoadError')
    );
    act(() => {
      (sheetError?.props.onRetry as (() => void) | undefined)?.();
    });
    expect(h.usersQuery.refetch).toHaveBeenCalledTimes(1);
  });
});
