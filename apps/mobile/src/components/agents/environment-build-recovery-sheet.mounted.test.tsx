import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { TestRenderer } from '@/test/renderer';
import { type EnvironmentBuildStatusRow } from '@/lib/cloud-environments/environment-build-copy';

import { EnvironmentBuildRecoverySheet } from './environment-build-recovery-sheet';

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('./environment-build-detail', () => ({ EnvironmentBuildDetail: 'EnvironmentBuildDetail' }));

type QueryResult = {
  data: EnvironmentBuildStatusRow | undefined;
  isError: boolean;
  isLoading: boolean;
  refetch: () => void;
};

type CapturedQueryOptions = {
  queryKey: readonly unknown[];
  refetchInterval?: (query: {
    state: { data?: { activeBuild?: { state: string } | null } };
  }) => number | false;
  retry?: boolean;
  staleTime?: number;
};

const holder = vi.hoisted(() => {
  const result: QueryResult = {
    data: undefined,
    isError: false,
    isLoading: false,
    refetch: () => undefined,
  };
  return { queries: [] as CapturedQueryOptions[], result };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: CapturedQueryOptions) => {
    holder.queries.push(options);
    return holder.result;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    cloudEnvironments: {
      buildStatus: {
        queryOptions: (input: unknown, options: Omit<CapturedQueryOptions, 'queryKey'>) => ({
          ...options,
          queryKey: ['cloudEnvironments', 'buildStatus', input],
        }),
      },
    },
  }),
}));

type SheetProps = {
  visible: boolean;
  environmentId: string;
  organizationId: string | undefined;
  onClose: () => void;
  onDismiss: () => void;
};

let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;

afterEach(() => {
  renderer?.unmount();
  renderer = undefined;
  holder.queries.length = 0;
  holder.result = {
    data: undefined,
    isError: false,
    isLoading: false,
    refetch: vi.fn<() => void>(),
  };
});

function sheetElement(overrides: Partial<SheetProps> = {}) {
  return createElement(EnvironmentBuildRecoverySheet, {
    visible: true,
    environmentId: 'env-1',
    organizationId: undefined,
    onClose: vi.fn<() => void>(),
    onDismiss: vi.fn<() => void>(),
    ...overrides,
  });
}

function mountSheet(overrides: Partial<SheetProps> = {}) {
  TestRenderer.act(() => {
    renderer = TestRenderer.create(sheetElement(overrides));
  });
  if (!renderer) {
    throw new Error('Environment build recovery sheet did not mount');
  }
  return renderer;
}

function updateSheet(overrides: Partial<SheetProps> = {}) {
  if (!renderer) {
    throw new Error('Environment build recovery sheet was not mounted');
  }
  TestRenderer.act(() => {
    renderer?.update(sheetElement(overrides));
  });
  return renderer;
}

function detail(root: TestRenderer.ReactTestInstance) {
  return root.findByType('EnvironmentBuildDetail');
}

describe('EnvironmentBuildRecoverySheet', () => {
  it('queries the build status only while visible and forwards refetch', () => {
    const refetch = vi.fn<() => void>();
    holder.result = { data: undefined, isError: false, isLoading: true, refetch };
    const mounted = mountSheet({ visible: false });

    expect(holder.queries).toEqual([]);
    expect(mounted.root.findAllByType('EnvironmentBuildDetail')).toEqual([]);

    updateSheet({ visible: true });
    expect(holder.queries).toHaveLength(1);
    expect(holder.queries[0]?.queryKey).toEqual([
      'cloudEnvironments',
      'buildStatus',
      { environmentId: 'env-1' },
    ]);
    expect(holder.queries[0]?.retry).toBe(false);
    expect(holder.queries[0]?.staleTime).toBe(0);
    const header = mounted.root.findByType('SheetHeader');
    expect(header.props.variant).toBe('close');
    expect(header.props.title).toBe('agentChat.environment.environmentBuildTitle');
    const detailNode = detail(mounted.root);
    expect(detailNode.props.environment).toEqual({
      id: 'env-1',
      name: 'agentChat.environment.environmentBuildTitle',
    });
    expect(detailNode.props.description).toBe('agentChat.environment.environmentBuildDescription');
    expect(detailNode.props.showHeader).toBe(false);
    expect(detailNode.props.status).toBeUndefined();
    expect(detailNode.props.buildStatusFailed).toBe(false);
    TestRenderer.act(() => {
      (detailNode.props.onRetryBuildStatus as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);

    updateSheet({ visible: false });
    expect(mounted.root.findAllByType('EnvironmentBuildDetail')).toEqual([]);
  });

  it('scopes the build status read to the organization', () => {
    mountSheet({ environmentId: 'env-9', organizationId: 'org-1' });

    expect(holder.queries[0]?.queryKey).toEqual([
      'cloudEnvironments',
      'buildStatus',
      { environmentId: 'env-9', organizationId: 'org-1' },
    ]);
  });

  it('polls at 3000 ms only while a build is active', () => {
    mountSheet();
    const interval = holder.queries[0]?.refetchInterval;
    if (!interval) {
      throw new Error('the build status read did not register a polling interval');
    }

    for (const state of ['queued', 'preparing', 'capturing', 'publishing', 'stopping']) {
      expect(interval({ state: { data: { activeBuild: { state } } } })).toBe(3_000);
    }
    for (const state of ['succeeded', 'failed', 'canceled', 'obsolete']) {
      expect(interval({ state: { data: { activeBuild: { state } } } })).toBe(false);
    }
    expect(interval({ state: { data: { activeBuild: null } } })).toBe(false);
    expect(interval({ state: { data: {} } })).toBe(false);
    expect(interval({ state: {} })).toBe(false);
  });

  it('surfaces a failed status read as a retryable error', () => {
    const refetch = vi.fn<() => void>();
    holder.result = { data: undefined, isError: true, isLoading: false, refetch };
    const mounted = mountSheet();

    const detailNode = detail(mounted.root);
    expect(detailNode.props.status).toBeUndefined();
    expect(detailNode.props.buildStatusFailed).toBe(true);
    TestRenderer.act(() => {
      (detailNode.props.onRetryBuildStatus as () => void)();
    });
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it.each(['empty', 'failed', 'building', 'read-only'] as const)(
    'forwards the %s build status to the detail',
    state => {
      const status = {
        environmentId: 'env-1',
        supported: true,
        activeBuild: state === 'building' ? { state: 'preparing' } : null,
        latestBuild: state === 'failed' ? { state: 'failed', failureReason: 'setup_failed' } : null,
        published: state === 'read-only' ? { stale: null } : null,
      } as unknown as EnvironmentBuildStatusRow;
      holder.result = {
        data: status,
        isError: false,
        isLoading: false,
        refetch: vi.fn<() => void>(),
      };
      const mounted = mountSheet();

      expect(detail(mounted.root).props.status).toBe(status);
    }
  );

  it('forwards close and native dismissal callbacks to the sheet', () => {
    const onClose = vi.fn<() => void>();
    const onDismiss = vi.fn<() => void>();
    const mounted = mountSheet({ onClose, onDismiss });
    const sheet = mounted.root.findByType('Sheet');

    expect(sheet.props.visible).toBe(true);
    TestRenderer.act(() => {
      (sheet.props.onClose as () => void)();
      (sheet.props.onDismiss as () => void)();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
