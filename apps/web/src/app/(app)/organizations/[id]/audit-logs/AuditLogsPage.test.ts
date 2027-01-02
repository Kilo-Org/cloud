import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Root } from 'react-dom/client';
import type * as UtsSessionProviderModule from '@/components/auth/UtsSessionProvider';
import type {
  OrganizationPlan,
  OrganizationRole,
} from '@kilocode/web-shared/lib/organizations/organization-types';
import { installLinkedom } from '@/tests/setup/installLinkedom';

type QueryOptions = { enabled?: boolean } & Record<string, unknown>;
type QueryResult = { data?: unknown; isLoading: boolean; error: unknown };
type BrowserViewerStatus = 'authenticated' | 'unauthenticated' | 'loading';

let mockViewerStatus: BrowserViewerStatus = 'authenticated';
let mockIdentityReset = 0;
let mockViewerSession: string | null = 'session-1';
let mockViewerUserId: string | undefined = 'u1';
const mockRoleInputs: Array<OrganizationRole | null | undefined> = [];
const mockQueryClient = {
  cancelQueries: jest.fn(),
  getQueryCache: jest.fn(() => ({ findAll: jest.fn(() => []) })),
  removeQueries: jest.fn(),
};
const mockBrowserViewer = () => ({
  status: mockViewerStatus,
  identityPending: false,
  id: mockViewerUserId,
  kiloUserId: mockViewerUserId,
  name: 'Person',
  email: mockViewerUserId ? 'person@example.com' : undefined,
  isAdmin: false,
  isNewUser: false,
});
const mockUtsStatus = () => ({
  status: mockViewerStatus,
  family: 'uts',
  isNewUser: false,
  viewerAttempt: null,
  checkSettled: true,
  seedRetired: false,
  identityReset: mockIdentityReset,
  viewerSession: mockViewerSession,
});
let mockQueryResults: Record<string, QueryResult> = {};
const mockAuditLogsListQueryOptions = jest.fn((input: object) => ({
  ...input,
  queryKey: ['auditLogs.list'],
}));
const mockAuditLogsSummaryQueryOptions = jest.fn((input: object) => ({
  ...input,
  queryKey: ['auditLogs.getSummary'],
}));
const mockUseQuery = jest.fn((options: QueryOptions): QueryResult => {
  const key = (options.queryKey as string[] | undefined)?.[0];
  return mockQueryResults[key ?? ''] ?? { data: undefined, isLoading: false, error: null };
});
const mockUseOrganizationWithMembers = jest.fn(
  (
    ..._args: unknown[]
  ): { data: { plan: OrganizationPlan; callerRole?: OrganizationRole } | undefined } => ({
    data: undefined,
  })
);
const mockImmediateFilters = { fuzzySearch: 'live search', actorEmail: 'live@example.com' };
const mockDebouncedFilters = {
  fuzzySearch: 'committed search',
  actorEmail: 'committed@example.com',
};
let mockAuditLogsTableProps: Record<string, unknown> | undefined;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      auditLogs: {
        list: { queryOptions: mockAuditLogsListQueryOptions },
        getSummary: { queryOptions: mockAuditLogsSummaryQueryOptions },
      },
    },
  }),
}));
jest.mock('@tanstack/react-query', () => ({
  useQuery: (...args: [QueryOptions]) => mockUseQuery(...args),
  useQueryClient: () => mockQueryClient,
}));
jest.mock('@/components/organizations/OrganizationContextWrapper', () => ({
  useEffectiveOrganizationRole: (role?: OrganizationRole | null) => {
    mockRoleInputs.push(role);
    return { userRole: role ?? 'member' };
  },
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));
jest.mock('@/components/auth/UtsSessionProvider', () => {
  const actual = jest.requireActual<typeof UtsSessionProviderModule>(
    '@/components/auth/UtsSessionProvider'
  );
  return {
    clearOrganizationAuditLogQueries: actual.clearOrganizationAuditLogQueries,
    useBrowserViewer: () => mockBrowserViewer(),
    useUtsBrowserStatus: () => mockUtsStatus(),
  };
});
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: () => null,
}));
jest.mock('@/components/organizations/OrganizationPageHeader', () => ({
  OrganizationPageHeader: () => null,
}));
jest.mock('@/components/organizations/audit-logs/AuditLogsTable', () => ({
  AuditLogsTable: (props: Record<string, unknown>) => {
    mockAuditLogsTableProps = props;
    return React.createElement('div', { 'data-testid': 'audit-logs-table' });
  },
}));
jest.mock('@/components/organizations/audit-logs/AuditLogsPagination', () => ({
  AuditLogsPagination: () => null,
  useAuditLogsPagination: () => ({
    currentPage: { before: undefined, after: undefined },
    currentPageNumber: 1,
    goNext: jest.fn(),
    goPrevious: jest.fn(),
    reset: jest.fn(),
  }),
}));
jest.mock('@/components/organizations/audit-logs/useAuditLogsFilters', () => ({
  useAuditLogsFilters: () => ({
    filters: mockImmediateFilters,
    debouncedFilters: mockDebouncedFilters,
    setFilter: jest.fn(),
    clearFilters: jest.fn(),
  }),
}));
jest.mock('@/components/ui/alert', () => ({
  Alert: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', { 'data-testid': 'alert' }, children),
  AlertDescription: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, onClick }: { children?: React.ReactNode; onClick?: () => void }) =>
    React.createElement('button', { type: 'button', onClick }, children),
}));

const PEER_SIGN_OUT = JSON.stringify({
  event: 'session',
  data: { trigger: 'signout' },
  timestamp: 1764331200,
});

type PageProps = {
  organizationId: string;
  role: OrganizationRole;
  organizationPlan: OrganizationPlan;
};

type MountedPage = {
  dom: ReturnType<typeof installLinkedom>;
  root: Root;
  rerender: () => Promise<void>;
  dispatch: (event: Event) => Promise<void>;
};

let mountedPage: MountedPage | undefined;

async function mountPage(
  Component: React.ComponentType<PageProps>,
  props: Partial<PageProps> = {}
) {
  const dom = installLinkedom({ globals: { React } });
  Object.defineProperty(dom.window, 'location', {
    value: { href: 'https://example.test/', protocol: 'https:', reload: jest.fn() },
    configurable: true,
    writable: true,
  });
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(dom.container);
  const fullProps: PageProps = {
    organizationId: 'org-1',
    role: 'owner',
    organizationPlan: 'enterprise',
    ...props,
  };
  const rerender = async () => {
    await act(async () => {
      root.render(React.createElement(Component, fullProps));
    });
  };
  await rerender();
  const mounted: MountedPage = {
    dom,
    root,
    rerender,
    dispatch: async event => {
      await act(async () => {
        dom.window.dispatchEvent(event);
      });
    },
  };
  mountedPage = mounted;
  return mounted;
}

async function loadComponents() {
  const pageModule = await import('./page');
  const auditLogsModule = await import('./AuditLogsPage');
  return { page: pageModule.default, AuditLogsPage: auditLogsModule.AuditLogsPage };
}

describe('AuditLogsPage', () => {
  beforeEach(() => {
    mockViewerStatus = 'authenticated';
    mockIdentityReset = 0;
    mockViewerSession = 'session-1';
    mockViewerUserId = 'u1';
    mockRoleInputs.length = 0;
    mockQueryClient.cancelQueries.mockClear();
    mockQueryClient.removeQueries.mockClear();
    mockQueryResults = {};
    mockAuditLogsListQueryOptions.mockClear();
    mockAuditLogsSummaryQueryOptions.mockClear();
    mockUseQuery.mockClear();
    mockUseOrganizationWithMembers.mockClear();
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });
    mockAuditLogsTableProps = undefined;
  });

  afterEach(async () => {
    if (!mountedPage) return;
    const { root, dom } = mountedPage;
    mountedPage = undefined;
    await act(async () => {
      root.unmount();
    });
    dom.cleanup();
  });

  function enabledByKey() {
    const enabled = new Map<string | undefined, boolean | undefined>();
    for (const [options] of mockUseQuery.mock.calls) {
      enabled.set((options.queryKey as string[] | undefined)?.[0], options.enabled);
    }
    return enabled;
  }

  it.each(['teams', 'enterprise'] as const)(
    'passes organization.plan (%s) from OrganizationByPageLayout to AuditLogsPage',
    async plan => {
      const { page } = await loadComponents();

      const element = (await page({
        params: Promise.resolve({ id: 'org-1' }),
      })) as React.ReactElement<{
        render: (args: {
          role: OrganizationRole;
          organization: { id: string; plan: OrganizationPlan };
        }) => React.ReactNode;
      }>;
      const renderResult = element.props.render({
        role: 'owner',
        organization: { id: 'org-1', plan },
      });

      const child = renderResult as React.ReactElement<{
        organizationId: string;
        role: OrganizationRole;
        organizationPlan: OrganizationPlan;
      }>;
      expect(child.props.organizationId).toBe('org-1');
      expect(child.props.role).toBe('owner');
      expect(child.props.organizationPlan).toBe(plan);
    }
  );

  it('normalizes an unrecognized organization plan to a non-enterprise plan', async () => {
    const { page } = await loadComponents();

    const element = (await page({
      params: Promise.resolve({ id: 'org-1' }),
    })) as React.ReactElement<{
      render: (args: {
        role: OrganizationRole;
        organization: { id: string; plan: OrganizationPlan };
      }) => React.ReactNode;
    }>;
    const renderResult = element.props.render({
      role: 'owner',
      organization: { id: 'org-1', plan: 'pro' as OrganizationPlan },
    });

    const child = renderResult as React.ReactElement<{
      organizationId: string;
      role: OrganizationRole;
      organizationPlan: OrganizationPlan;
    }>;
    expect(child.props.organizationPlan).toBe('teams');
  });

  it('enables audit log queries immediately for enterprise owners', async () => {
    const { AuditLogsPage } = await loadComponents();

    renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'enterprise',
      })
    );

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1', { enabled: true });
    expect(mockAuditLogsListQueryOptions).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1' })
    );
    const enabledByKey = new Map(
      mockUseQuery.mock.calls.map(([options]) => [
        (options.queryKey as string[])[0],
        options.enabled,
      ])
    );
    expect(enabledByKey.get('auditLogs.list')).toBe(true);
    expect(enabledByKey.get('auditLogs.getSummary')).toBe(true);
  });

  it('passes debounced filters to list query and immediate filters to table', async () => {
    const { AuditLogsPage } = await loadComponents();

    renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'enterprise',
      })
    );

    expect(mockAuditLogsListQueryOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        fuzzySearch: 'committed search',
        actorEmail: 'committed@example.com',
      })
    );
    expect(mockAuditLogsTableProps?.filters).toEqual(mockImmediateFilters);
  });

  it('uses the live organization plan over a stale SSR enterprise prop', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockUseOrganizationWithMembers.mockReturnValue({ data: { plan: 'teams' } });

    const html = renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'enterprise',
      })
    );

    expect(mockUseQuery.mock.calls.every(([options]) => options.enabled === false)).toBe(true);
    expect(html).toContain('permission to view audit logs.');
  });

  it('uses the live organization plan over a stale SSR teams prop', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockUseOrganizationWithMembers.mockReturnValue({ data: { plan: 'enterprise' } });

    renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'teams',
      })
    );

    const enabledByKey = new Map(
      mockUseQuery.mock.calls.map(([options]) => [
        (options.queryKey as string[])[0],
        options.enabled,
      ])
    );
    expect(enabledByKey.get('auditLogs.list')).toBe(true);
    expect(enabledByKey.get('auditLogs.getSummary')).toBe(true);
  });

  it('falls back to the SSR plan while the live organization query is loading', async () => {
    const { AuditLogsPage } = await loadComponents();

    renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'enterprise',
      })
    );

    const enabledByKey = new Map(
      mockUseQuery.mock.calls.map(([options]) => [
        (options.queryKey as string[])[0],
        options.enabled,
      ])
    );
    expect(enabledByKey.get('auditLogs.list')).toBe(true);
    expect(enabledByKey.get('auditLogs.getSummary')).toBe(true);
  });

  it('prefers the live callerRole over a stale SSR owner prop', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockUseOrganizationWithMembers.mockReturnValue({
      data: { plan: 'enterprise', callerRole: 'member' },
    });

    const html = renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'enterprise',
      })
    );

    expect(mockRoleInputs).toContain('member');
    expect(mockUseQuery.mock.calls.every(([options]) => options.enabled === false)).toBe(true);
    expect(html).toContain('permission to view audit logs.');
  });

  it('retires on a peer-tab sign-out, disables queries, and clears audit log caches', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockQueryResults = {
      'auditLogs.list': {
        data: { logs: [{ id: 'event-1' }], hasNext: false, hasPrevious: false, pageSize: 50 },
        isLoading: false,
        error: null,
      },
      'auditLogs.getSummary': {
        data: { totalEvents: 7, earliestEvent: null, latestEvent: null },
        isLoading: false,
        error: null,
      },
    };
    const mounted = await mountPage(AuditLogsPage);
    const { dom } = mounted;
    expect(dom.container.textContent).toContain('Total Events');
    expect(dom.container.querySelector('[data-testid="audit-logs-table"]')).not.toBeNull();

    const unrelated = new dom.window.Event('storage');
    Object.assign(unrelated, { key: 'kilo.other', newValue: PEER_SIGN_OUT, storageArea: null });
    await mounted.dispatch(unrelated);
    expect(dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    const signOut = new dom.window.Event('storage');
    Object.assign(signOut, {
      key: 'nextauth.message',
      newValue: PEER_SIGN_OUT,
      storageArea: null,
    });
    await mounted.dispatch(signOut);

    expect(dom.container.textContent).toContain('Your session changed.');
    expect(dom.container.textContent).toContain('Reload page');
    expect(dom.container.textContent).not.toContain('Total Events');
    expect(dom.container.querySelector('[data-testid="audit-logs-table"]')).toBeNull();
    expect(mockUseOrganizationWithMembers).toHaveBeenLastCalledWith('org-1', { enabled: false });
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(enabledByKey().get('auditLogs.getSummary')).toBe(false);
    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'withMembers']],
    });
  });

  it('retires on a persisted pageshow but not an ordinary pageshow', async () => {
    const { AuditLogsPage } = await loadComponents();
    const mounted = await mountPage(AuditLogsPage);
    const { dom } = mounted;

    const notPersisted = new dom.window.Event('pageshow');
    Object.assign(notPersisted, { persisted: false });
    await mounted.dispatch(notPersisted);
    expect(dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    const persisted = new dom.window.Event('pageshow');
    Object.assign(persisted, { persisted: true });
    await mounted.dispatch(persisted);
    expect(dom.container.textContent).toContain('Your session changed.');
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
  });

  const retirementCases: Array<readonly [string, () => void]> = [
    ['status becomes unauthenticated', () => void (mockViewerStatus = 'unauthenticated')],
    ['identityReset increments', () => void (mockIdentityReset = 1)],
    ['viewerSession changes', () => void (mockViewerSession = 'session-2')],
    ['kiloUserId changes', () => void (mockViewerUserId = 'u2')],
  ];
  it.each(retirementCases)('retires and clears cache when %s', async (_name, mutate) => {
    const { AuditLogsPage } = await loadComponents();
    const mounted = await mountPage(AuditLogsPage);
    mutate();
    await mounted.rerender();

    expect(mounted.dom.container.textContent).toContain('Your session changed.');
    expect(mockUseOrganizationWithMembers).toHaveBeenLastCalledWith('org-1', { enabled: false });
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'withMembers']],
    });
  });

  it('does not retire on initial loading-to-authenticated resolution or an unchanged session', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockViewerStatus = 'loading';
    mockViewerSession = null;
    mockViewerUserId = undefined;
    const mounted = await mountPage(AuditLogsPage);
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');

    mockViewerStatus = 'authenticated';
    mockViewerSession = 'session-1';
    mockViewerUserId = 'u1';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');
    expect(mounted.dom.container.querySelector('[data-testid="audit-logs-table"]')).not.toBeNull();
    expect(enabledByKey().get('auditLogs.list')).toBe(true);
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    await mounted.rerender();
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.removeQueries).not.toHaveBeenCalled();
  });

  it('retires when the session changes after resolving from a loading mount', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockViewerStatus = 'loading';
    mockViewerSession = null;
    mockViewerUserId = undefined;
    const mounted = await mountPage(AuditLogsPage);
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');

    mockViewerStatus = 'authenticated';
    mockViewerSession = 'session-1';
    mockViewerUserId = 'u1';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    mockViewerSession = 'session-2';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).toContain('Your session changed.');
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'withMembers']],
    });
  });

  it('preserves bound fields when another field resolves while one is transiently missing', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockViewerStatus = 'loading';
    mockViewerSession = null;
    mockViewerUserId = undefined;
    const mounted = await mountPage(AuditLogsPage);
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');

    mockViewerStatus = 'authenticated';
    mockViewerSession = 'session-1';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    mockViewerSession = null;
    mockViewerUserId = 'u1';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');
    expect(mockQueryClient.cancelQueries).not.toHaveBeenCalled();

    mockViewerSession = 'session-2';
    await mounted.rerender();
    expect(mounted.dom.container.textContent).toContain('Your session changed.');
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'withMembers']],
    });
  });

  it('retires when a field resolves in the same render another field changes', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockIdentityReset = 0;
    mockViewerStatus = 'loading';
    mockViewerSession = null;
    mockViewerUserId = undefined;
    const mounted = await mountPage(AuditLogsPage);
    expect(mounted.dom.container.textContent).not.toContain('Your session changed.');

    mockViewerStatus = 'authenticated';
    mockIdentityReset = 1;
    mockViewerSession = 'session-2';
    mockViewerUserId = 'u2';
    await mounted.rerender();

    expect(mounted.dom.container.textContent).toContain('Your session changed.');
    expect(enabledByKey().get('auditLogs.list')).toBe(false);
    expect(mockQueryClient.cancelQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'auditLogs']],
    });
    expect(mockQueryClient.removeQueries).toHaveBeenCalledWith({
      queryKey: [['organizations', 'withMembers']],
    });
  });

  it('keeps queries disabled for enterprise non-owners', async () => {
    const { AuditLogsPage } = await loadComponents();

    const html = renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'member',
        organizationPlan: 'enterprise',
      })
    );

    expect(mockUseQuery.mock.calls.every(([options]) => options.enabled === false)).toBe(true);
    expect(html).toContain('permission to view audit logs.');
  });

  it('keeps queries disabled for non-enterprise owners', async () => {
    const { AuditLogsPage } = await loadComponents();

    const html = renderToStaticMarkup(
      React.createElement(AuditLogsPage, {
        organizationId: 'org-1',
        role: 'owner',
        organizationPlan: 'teams',
      })
    );

    expect(mockUseQuery.mock.calls.every(([options]) => options.enabled === false)).toBe(true);
    expect(html).toContain('permission to view audit logs.');
  });
});
