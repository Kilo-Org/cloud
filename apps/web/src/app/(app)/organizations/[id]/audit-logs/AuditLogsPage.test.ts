import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  OrganizationPlan,
  OrganizationRole,
} from '@kilocode/web-shared/lib/organizations/organization-types';

type QueryOptions = { enabled?: boolean } & Record<string, unknown>;
type QueryResult = { data?: unknown; isLoading: boolean; error: unknown };

let mockEffectiveRole: OrganizationRole = 'owner';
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
const mockUseOrganizationWithMembers = jest.fn((..._args: unknown[]) => ({
  data: undefined as { plan: OrganizationPlan } | undefined,
}));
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
}));
jest.mock('@/components/organizations/OrganizationContextWrapper', () => ({
  useEffectiveOrganizationRole: () => ({ userRole: mockEffectiveRole }),
}));
jest.mock('@/app/api/organizations/hooks', () => ({
  useOrganizationWithMembers: (...args: unknown[]) => mockUseOrganizationWithMembers(...args),
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: () => null,
}));
jest.mock('@/components/organizations/OrganizationPageHeader', () => ({
  OrganizationPageHeader: () => null,
}));
jest.mock('@/components/organizations/audit-logs/AuditLogsTable', () => ({
  AuditLogsTable: (props: Record<string, unknown>) => {
    mockAuditLogsTableProps = props;
    return null;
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

async function loadComponents() {
  const pageModule = await import('./page');
  const auditLogsModule = await import('./AuditLogsPage');
  return { page: pageModule.default, AuditLogsPage: auditLogsModule.AuditLogsPage };
}

describe('AuditLogsPage', () => {
  beforeEach(() => {
    mockEffectiveRole = 'owner';
    mockQueryResults = {};
    mockAuditLogsListQueryOptions.mockClear();
    mockAuditLogsSummaryQueryOptions.mockClear();
    mockUseQuery.mockClear();
    mockUseOrganizationWithMembers.mockClear();
    mockUseOrganizationWithMembers.mockReturnValue({ data: undefined });
    mockAuditLogsTableProps = undefined;
  });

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

    expect(mockUseOrganizationWithMembers).toHaveBeenCalledWith('org-1');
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

  it('keeps queries disabled for enterprise non-owners', async () => {
    const { AuditLogsPage } = await loadComponents();
    mockEffectiveRole = 'member';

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
