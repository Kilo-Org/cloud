import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { DataExportScreen } from './data-export-screen';

type Export = {
  id: string;
  status: string;
  requestedAt: string;
  failureMessage: string | null;
};

type Access = { enabled: boolean };
type Exports = { exports: Export[] };

const ACCESS_KEY = ['userExports', 'uiAccess'] as const;
const LIST_KEY = ['userExports', 'list'] as const;

const state = vi.hoisted(
  (): {
    accessQuery: Mock<() => Promise<Access>>;
    listQuery: Mock<() => Promise<Exports>>;
  } => ({
    accessQuery: vi.fn(),
    listQuery: vi.fn(),
  })
);

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    userExports: {
      uiAccess: {
        queryOptions: () => ({
          queryKey: ACCESS_KEY,
          queryFn: () => state.accessQuery(),
        }),
      },
      list: {
        queryOptions: () => ({
          queryKey: LIST_KEY,
          queryFn: () => state.listQuery(),
        }),
        queryKey: () => LIST_KEY,
      },
      request: { mutationOptions: () => ({ mutationFn: () => Promise.resolve() }) },
      requestDownloadCode: { mutationOptions: () => ({ mutationFn: () => Promise.resolve() }) },
      createDownload: { mutationOptions: () => ({ mutationFn: () => Promise.resolve() }) },
    },
  }),
}));
vi.mock('sonner-native', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/data-export-download', () => ({
  shareDataExport: vi.fn(),
  getDataExportFailureMessage: () => 'Download failed',
}));
vi.mock('@/lib/format', () => ({ formatDate: () => 'Nov 12, 2026' }));
vi.mock('@/components/account/data-export-row', () => ({ ExportRow: 'ExportRow' }));
vi.mock('@/components/ui/icons', () => ({
  Archive: 'Archive',
  FileText: 'FileText',
  Share: 'Share',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-band', () => ({ useShortCenteredBand: () => false }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));

let renderer: ReactTestRenderer | undefined = undefined;

function readyExport(): Export {
  return {
    id: 'export-1',
    status: 'ready',
    requestedAt: '2026-11-12T10:00:00Z',
    failureMessage: null,
  };
}

function findNodes(root: ReactTestRenderer['root'], type: string) {
  return root.findAll(node => Object.is(node.type, type));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.accessQuery.mockReset();
  state.listQuery.mockReset();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('DataExportScreen concurrency', () => {
  it('starts the export list alongside the access check on a cold open', async () => {
    const access = Promise.withResolvers<Access>();
    const list = Promise.withResolvers<Exports>();
    state.accessQuery.mockReturnValue(access.promise);
    state.listQuery.mockReturnValue(list.promise);

    const view = await renderWithProviders(createElement(DataExportScreen));
    renderer = view.renderer;
    const root = view.renderer.root;

    expect(state.accessQuery).toHaveBeenCalledTimes(1);
    expect(state.listQuery).toHaveBeenCalledTimes(1);
    expect(findNodes(root, 'CenteredState')).toHaveLength(1);
    expect(findNodes(root, 'Skeleton').length).toBeGreaterThan(0);
    expect(findNodes(root, 'EmptyState')).toHaveLength(0);
    expect(findNodes(root, 'ExportRow')).toHaveLength(0);

    await act(async () => {
      access.resolve({ enabled: true });
      list.resolve({ exports: [readyExport()] });
      await Promise.all([access.promise, list.promise]);
    });
    await waitFor(() => findNodes(root, 'ExportRow').length === 1);

    expect(findNodes(root, 'ExportRow')).toHaveLength(1);
    expect(findNodes(root, 'Skeleton')).toHaveLength(0);
    expect(state.listQuery).toHaveBeenCalledTimes(1);
  });

  it('shows row placeholders when access resolves before the list', async () => {
    const access = Promise.withResolvers<Access>();
    const list = Promise.withResolvers<Exports>();
    state.accessQuery.mockReturnValue(access.promise);
    state.listQuery.mockReturnValue(list.promise);

    const view = await renderWithProviders(createElement(DataExportScreen));
    renderer = view.renderer;
    const root = view.renderer.root;

    await act(async () => {
      access.resolve({ enabled: true });
      await access.promise;
    });
    await waitFor(() => findNodes(root, 'RowSkeleton').length > 0);

    expect(findNodes(root, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(findNodes(root, 'ExportRow')).toHaveLength(0);
    expect(state.listQuery).toHaveBeenCalledTimes(1);
  });

  it('keeps the list query disabled when access is already cached as unavailable', async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(ACCESS_KEY, { enabled: false });
    state.accessQuery.mockReturnValue(new Promise<Access>(() => undefined));
    state.listQuery.mockReturnValue(new Promise<Exports>(() => undefined));

    const view = await renderWithProviders(createElement(DataExportScreen), { queryClient });
    renderer = view.renderer;
    const root = view.renderer.root;

    expect(state.accessQuery).not.toHaveBeenCalled();
    expect(state.listQuery).not.toHaveBeenCalled();
    expect(findNodes(root, 'CenteredState')).toHaveLength(0);
    expect(findNodes(root, 'EmptyState').map(node => node.props.title)).toEqual([
      "Data export isn't available yet",
    ]);
  });

  it('retries both queries from the access error when both failed', async () => {
    const access = Promise.withResolvers<Access>();
    const list = Promise.withResolvers<Exports>();
    state.accessQuery.mockReturnValue(access.promise);
    state.listQuery.mockReturnValue(list.promise);

    const view = await renderWithProviders(createElement(DataExportScreen));
    renderer = view.renderer;
    const root = view.renderer.root;

    await act(async () => {
      access.reject(new Error('offline'));
      list.reject(new Error('offline'));
      await Promise.allSettled([access.promise, list.promise]);
    });

    await waitFor(() => findNodes(root, 'QueryError').length === 1);
    const queryError = root.find(node => Object.is(node.type, 'QueryError'));

    const nextAccess = Promise.withResolvers<Access>();
    const nextList = Promise.withResolvers<Exports>();
    state.accessQuery.mockReturnValue(nextAccess.promise);
    state.listQuery.mockReturnValue(nextList.promise);

    act(() => {
      (queryError.props.onRetry as () => void)();
    });
    await waitFor(
      () => state.accessQuery.mock.calls.length === 2 && state.listQuery.mock.calls.length === 2
    );

    expect(state.accessQuery).toHaveBeenCalledTimes(2);
    expect(state.listQuery).toHaveBeenCalledTimes(2);

    await act(async () => {
      nextAccess.resolve({ enabled: true });
      nextList.resolve({ exports: [] });
      await Promise.all([nextAccess.promise, nextList.promise]);
    });
    await waitFor(
      () =>
        findNodes(root, 'EmptyState')
          .map(node => node.props.title)
          .join(',') === 'No exports yet'
    );

    expect(findNodes(root, 'EmptyState').map(node => node.props.title)).toEqual(['No exports yet']);
  });

  it('retries only the access query when the list query already succeeded', async () => {
    const access = Promise.withResolvers<Access>();
    const list = Promise.withResolvers<Exports>();
    state.accessQuery.mockReturnValue(access.promise);
    state.listQuery.mockReturnValue(list.promise);

    const view = await renderWithProviders(createElement(DataExportScreen));
    renderer = view.renderer;
    const root = view.renderer.root;

    await act(async () => {
      access.reject(new Error('offline'));
      list.resolve({ exports: [readyExport()] });
      await Promise.allSettled([access.promise, list.promise]);
    });

    await waitFor(() => findNodes(root, 'QueryError').length === 1);
    const queryError = root.find(node => Object.is(node.type, 'QueryError'));

    state.accessQuery.mockReturnValue(new Promise<Access>(() => undefined));

    act(() => {
      (queryError.props.onRetry as () => void)();
    });
    await waitFor(() => state.accessQuery.mock.calls.length === 2);

    expect(state.accessQuery).toHaveBeenCalledTimes(2);
    expect(state.listQuery).toHaveBeenCalledTimes(1);
  });
});
