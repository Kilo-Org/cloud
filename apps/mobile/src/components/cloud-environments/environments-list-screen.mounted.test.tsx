import { createElement, type ElementType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { EnvironmentsListScreen } from './environments-list-screen';

const boundaryState = vi.hoisted(() => ({
  current: {
    organizationId: null as string | null,
    role: null as string | null,
    org: null as { organizationId: string } | null,
    isResolving: false,
  },
}));

const useCloudEnvironments = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({
  View: 'View',
}));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => boundaryState.current,
}));
vi.mock('@/lib/cloud-environments/use-cloud-environments', () => ({
  useCloudEnvironments,
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/icons', () => ({ Server: 'Server' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));

const BOUNDARY = 'OrganizationBoundary' as ElementType;
const CONFIGURE_ROW = 'ConfigureRow' as ElementType;
const EMPTY_STATE = 'EmptyState' as ElementType;
const QUERY_ERROR = 'QueryError' as ElementType;
const ROW_SKELETON = 'RowSkeleton' as ElementType;

type QueryState = {
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  data: readonly unknown[];
  refetch: ReturnType<typeof vi.fn>;
};

function queryState(overrides: Partial<QueryState> = {}): QueryState {
  return {
    isPending: false,
    isError: false,
    isFetching: false,
    data: [],
    refetch: vi.fn(),
    ...overrides,
  };
}

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(organizationId?: string): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement(EnvironmentsListScreen, { organizationId }));
  renderer = view.renderer;
  return view.renderer.root;
}

beforeEach(() => {
  boundaryState.current = {
    organizationId: null,
    role: null,
    org: null,
    isResolving: false,
  };
  useCloudEnvironments.mockReset();
  useCloudEnvironments.mockReturnValue(queryState());
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('EnvironmentsListScreen', () => {
  it('waits for organization membership before starting the list read', async () => {
    boundaryState.current = {
      organizationId: 'org-1',
      role: null,
      org: null,
      isResolving: false,
    };
    useCloudEnvironments.mockReturnValue(queryState({ isPending: true }));

    const root = await mount('org-1');

    expect(useCloudEnvironments).toHaveBeenCalledWith('org-1', false);
    expect(root.findAll(node => Object.is(node.type, BOUNDARY))).toHaveLength(1);
  });

  it('enables the list read once organization membership resolves', async () => {
    boundaryState.current = {
      organizationId: 'org-1',
      role: 'admin',
      org: { organizationId: 'org-1' },
      isResolving: false,
    };

    const root = await mount('org-1');

    expect(useCloudEnvironments).toHaveBeenCalledWith('org-1', true);
    expect(root.findAll(node => Object.is(node.type, BOUNDARY))).toHaveLength(0);
  });

  it('renders skeleton rows while loading', async () => {
    useCloudEnvironments.mockReturnValue(queryState({ isPending: true }));

    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, ROW_SKELETON))).toHaveLength(2);
    expect(root.findAll(node => Object.is(node.type, EMPTY_STATE))).toHaveLength(0);
  });

  it('renders the empty state when the owner has no environments', async () => {
    useCloudEnvironments.mockReturnValue(queryState({ data: [] }));

    const root = await mount();

    const empty = root.findAll(node => Object.is(node.type, EMPTY_STATE));
    expect(empty).toHaveLength(1);
    expect(empty[0]?.props.title).toBe(i18n.t('cloudAgent.environments.emptyTitle'));
  });

  it('renders a retryable error when the list read fails', async () => {
    const refetch = vi.fn();
    useCloudEnvironments.mockReturnValue(queryState({ isError: true, data: [], refetch }));

    const root = await mount();

    const errors = root.findAll(node => Object.is(node.type, QUERY_ERROR));
    expect(errors).toHaveLength(1);
    const onRetry = errors[0]?.props.onRetry as (() => void) | undefined;
    act(() => {
      if (onRetry) {
        onRetry();
      }
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('renders v1 and multi-repository v2 environments with their configuration counts', async () => {
    useCloudEnvironments.mockReturnValue(
      queryState({
        data: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Primary',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            plainVarCount: 1,
            secretCount: 2,
            commandCount: 0,
            configurationRevision: 1,
            sandboxAllocation: null,
            platform: 'github',
            repoFullName: 'acme/widgets',
            gitlabCloneUrl: null,
            bitbucketWorkspaceUuid: null,
            bitbucketRepositoryUuid: null,
          },
          {
            id: '00000000-0000-4000-8000-000000000002',
            name: 'Multi',
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            plainVarCount: 0,
            secretCount: 1,
            commandCount: 0,
            configurationRevision: 1,
            sandboxAllocation: null,
            repositories: [
              { platform: 'github', repoFullName: 'acme/api' },
              {
                platform: 'gitlab',
                repoFullName: 'acme/web',
                gitlabCloneUrl: 'https://gitlab.example.com/acme/web.git',
              },
            ],
          },
        ],
      })
    );

    const root = await mount();

    const rows = root.findAll(node => Object.is(node.type, CONFIGURE_ROW));
    expect(rows.map(row => row.props.title)).toEqual(['Primary', 'Multi']);
    expect(rows.map(row => row.props.subtitle)).toEqual([
      '\u2068acme/widgets\u2069 · \u20681 var\u2069 · \u20682 secrets\u2069',
      '\u2068acme/api, acme/web\u2069 · \u20681 secret\u2069',
    ]);
  });
});
