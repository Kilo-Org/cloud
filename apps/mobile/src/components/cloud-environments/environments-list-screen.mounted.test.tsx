import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type CloudEnvironmentSummaryRow } from '@/lib/cloud-environments/use-cloud-environments';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { EnvironmentsListScreen } from './environments-list-screen';

const fixture = vi.hoisted(() => ({
  boundary: {
    isResolving: false,
    org: null as { organizationId: string } | null,
  },
  list: {
    isPending: false,
    isError: false,
    isFetching: false,
    data: [] as unknown[],
    refetch: vi.fn(),
  },
  calls: [] as { organizationId: string | undefined; enabled: boolean }[],
}));

vi.mock('react-native', () => ({
  View: 'View',
  Platform: { OS: 'android' },
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => fixture.boundary,
}));
vi.mock('@/lib/hooks/use-route-foreground-refresh', () => ({ useRouteForegroundRefresh: vi.fn() }));
vi.mock('@/lib/cloud-environments/use-cloud-environments', () => ({
  useCloudEnvironments: (organizationId: string | undefined, enabled: boolean) => {
    fixture.calls.push({ organizationId, enabled });
    return fixture.list;
  },
  environmentRepositoryLabel: (environment: {
    repositories?: readonly { repoFullName: string }[];
    repoFullName?: string;
  }) =>
    environment.repositories?.map(repository => repository.repoFullName).join(', ') ??
    environment.repoFullName ??
    '',
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ Cloud: 'Cloud' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const ROW = 'ConfigureRow' as ElementType;
const ROW_SKELETON = 'RowSkeleton' as ElementType;
const EMPTY_STATE = 'EmptyState' as ElementType;
const QUERY_ERROR = 'QueryError' as ElementType;
const ORGANIZATION_BOUNDARY = 'OrganizationBoundary' as ElementType;

const base = {
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 0,
  configurationRevision: 1,
  sandboxAllocation: null,
} as const;

const v1Environment: CloudEnvironmentSummaryRow = {
  ...base,
  id: '00000000-0000-4000-8000-000000000001',
  name: 'Frontend workspace',
  platform: 'github',
  repoFullName: 'acme/web',
  gitlabCloneUrl: null,
  bitbucketWorkspaceUuid: null,
  bitbucketRepositoryUuid: null,
};

const v2Environment: CloudEnvironmentSummaryRow = {
  ...base,
  id: '00000000-0000-4000-8000-000000000002',
  name: 'Monorepo services',
  repositories: [
    { platform: 'github', repoFullName: 'acme/api' },
    {
      platform: 'gitlab',
      repoFullName: 'acme/shared',
      gitlabCloneUrl: 'https://gitlab.example/shared.git',
    },
  ],
};

let renderer: ReactTestRenderer | undefined = undefined;

function setList(next: Partial<typeof fixture.list>): void {
  Object.assign(fixture.list, {
    isPending: false,
    isError: false,
    isFetching: false,
    data: [],
    refetch: vi.fn(),
    ...next,
  });
}

async function mount(organizationId?: string): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement(EnvironmentsListScreen, { organizationId }));
  renderer = view.renderer;
  return view.renderer.root;
}

beforeEach(() => {
  fixture.boundary = { isResolving: false, org: null };
  fixture.calls.length = 0;
  setList({});
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  fixture.list.refetch.mockClear();
});

describe('EnvironmentsListScreen', () => {
  it('shows two row skeletons while the list is loading', async () => {
    setList({ isPending: true });
    const root = await mount();

    expect(root.findAllByType(ROW_SKELETON)).toHaveLength(2);
    expect(root.findAllByType(EMPTY_STATE)).toHaveLength(0);
    expect(root.findAllByType(ROW)).toHaveLength(0);
  });

  it('shows the empty state when the owner has no environments', async () => {
    setList({ data: [] });
    const root = await mount();

    const empty = root.findAllByType(EMPTY_STATE);
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('cloudAgent.environments.emptyTitle'));
    expect(root.findAllByType(ROW)).toHaveLength(0);
  });

  it('shows a retryable error and refetches when retried', async () => {
    const refetch = vi.fn();
    setList({ isError: true, isFetching: true, data: [], refetch });
    const root = await mount();

    const errors = root.findAllByType(QUERY_ERROR);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.props.isRetrying).toBe(true);
    const onRetry = errors[0]?.props.onRetry as (() => void) | undefined;
    expect(typeof onRetry).toBe('function');
    act(() => {
      if (onRetry) {
        onRetry();
      }
    });
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(root.findAllByType(EMPTY_STATE)).toHaveLength(0);
  });

  it('renders both v1 and v2 repository summaries without an empty state', async () => {
    setList({ data: [v1Environment, v2Environment] });
    const root = await mount();

    const rows = root.findAllByType(ROW);
    expect(rows.map(row => row.props.title)).toEqual(['Frontend workspace', 'Monorepo services']);
    expect(rows.map(row => row.props.subtitle)).toEqual(['acme/web', 'acme/api, acme/shared']);
    expect(root.findAllByType(EMPTY_STATE)).toHaveLength(0);
  });

  it('gates organization scope until membership resolves and forwards the organization', async () => {
    fixture.boundary = { isResolving: true, org: null };
    setList({ data: [v1Environment] });
    const blocked = await mount('org-1');

    expect(blocked.findAllByType(ORGANIZATION_BOUNDARY)).toHaveLength(1);
    expect(fixture.calls.at(-1)).toEqual({ organizationId: 'org-1', enabled: false });
    expect(blocked.findAllByType(ROW)).toHaveLength(0);

    act(() => renderer?.unmount());
    fixture.boundary = { isResolving: false, org: { organizationId: 'org-1' } };
    const resolved = await mount('org-1');

    expect(resolved.findAllByType(ORGANIZATION_BOUNDARY)).toHaveLength(0);
    expect(fixture.calls.at(-1)).toEqual({ organizationId: 'org-1', enabled: true });
    expect(resolved.findAllByType(ROW)).toHaveLength(1);
  });

  it('reads the personal list with no organization scope', async () => {
    setList({ data: [v1Environment] });
    const root = await mount();

    expect(fixture.calls.at(-1)).toEqual({ organizationId: undefined, enabled: true });
    expect(root.findAllByType(ROW)).toHaveLength(1);
  });
});
