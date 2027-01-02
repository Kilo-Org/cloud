// Shared mount and mock harness for the data-export mounted suites. The hoisted
// mocks below are registered when this module evaluates, before the screen and
// row modules the suites import, so both suites observe the same environment.

import { createElement, type ElementType } from 'react';
import { type Mock, vi } from 'vitest';

import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { DataExportScreen } from './data-export-screen';
import type * as ReactQuery from '@tanstack/react-query';

export type Export = {
  id: string;
  status: string;
  requestedAt: string;
  expiresAt: string | null;
  failureMessage: string | null;
};

type ScreenState = {
  access: { enabled: boolean };
  accessPending: boolean;
  accessError: boolean;
  exports: Export[];
  listError: boolean;
  listEnabled: boolean | undefined;
  mutations: Record<string, unknown>;
  calls: { name: string; input: unknown }[];
  pending: string;
  toastError: Mock;
};

const state = vi.hoisted((): ScreenState => ({
  access: { enabled: true },
  accessPending: false,
  accessError: false,
  exports: [],
  listError: false,
  listEnabled: undefined,
  mutations: {},
  calls: [],
  pending: '',
  toastError: vi.fn(),
}));
export { state };

/**
 * The mocked toast adapter and download/share bridge live here rather than in
 * each suite: the suites import these exports before the helper's mocks would
 * otherwise register, which would load the real native-backed modules.
 */
const mocks = vi.hoisted(() => ({
  announcingToast: { success: vi.fn(), error: vi.fn() },
  shareDataExport: vi.fn(),
}));
export const announcingToast = mocks.announcingToast;
export const shareDataExport = mocks.shareDataExport;

/** Records the callbacks one mutation is created with, and names its mutate call. */
function record(kind: string) {
  return (options: unknown) => {
    state.mutations[kind] = options;
    state.pending = kind;
    return {};
  };
}

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  View: 'View',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));
vi.mock('@tanstack/react-query', async importOriginal => {
  // The provider and client stay real so renderWithProviders works; only the
  // hooks the screen calls are replaced.
  const actual = await importOriginal<typeof ReactQuery>();
  return {
    ...actual,
    useQuery: (options: { kind: string; enabled?: boolean }) => {
      if (options.kind === 'access') {
        return {
          data: state.accessPending ? undefined : state.access,
          isPending: state.accessPending,
          isError: state.accessError,
          isFetching: false,
          refetch: vi.fn(),
        };
      }
      state.listEnabled = options.enabled;
      return {
        data: { exports: state.exports },
        isPending: false,
        isError: state.listError,
        isFetching: false,
        refetch: vi.fn(),
      };
    },
    useMutation: () => {
      const kind = state.pending;
      return {
        mutate: (input: unknown) => {
          state.calls.push({ name: kind, input });
        },
        isPending: false,
        variables: undefined,
      };
    },
    useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  };
});
vi.mock('sonner-native', () => ({
  toast: { error: state.toastError, success: vi.fn() },
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: mocks.announcingToast }));
vi.mock('@/lib/data-export-download', () => ({
  shareDataExport: mocks.shareDataExport,
  getDataExportFailureMessage: () => 'Download failed',
}));
vi.mock('@/lib/format', () => ({ formatDate: () => 'Nov 12, 2026' }));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    userExports: {
      uiAccess: { queryOptions: () => ({ kind: 'access' }) },
      list: { queryOptions: () => ({ kind: 'list' }), queryKey: () => [] },
      request: { mutationOptions: record('request') },
      requestDownloadCode: { mutationOptions: record('requestCode') },
      createDownload: { mutationOptions: record('download') },
    },
  }),
}));
vi.mock('@/components/ui/icons', () => ({
  Archive: 'Archive',
  FileText: 'FileText',
  Share: 'Share',
}));
// The row primitives notify a selection through the haptic bridge, which loads
// the expo runtime; the suites assert structure and behavior, not feedback.
vi.mock('@/lib/haptics', () => ({
  impactHaptic: () => undefined,
  notificationHaptic: () => undefined,
  selectionHaptic: () => undefined,
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/directional-icons', () => ({ DirectionalChevronRight: 'ChevronRight' }));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/centered-state-band', () => ({ useShortCenteredBand: () => false }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));

export const BUTTON = 'Button' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

export async function mount() {
  const view = await renderWithProviders(createElement(DataExportScreen));
  renderer = view.renderer;
  return view.renderer.root;
}

export function unmount() {
  act(() => renderer?.unmount());
  renderer = undefined;
}

export function button(root: ReactTestRenderer['root'], label: string) {
  const found = root.findAll(
    node =>
      Object.is(node.type, BUTTON) &&
      node.findAll(child => child.props.children === label).length > 0
  );
  const [first] = found;
  if (!first) {
    throw new Error(`missing ${label} button`);
  }
  return first;
}

export function texts(root: ReactTestRenderer['root']) {
  return [
    ...root.findAll(node => Object.is(node.type, 'Text')).map(node => node.props.children),
    ...root
      .findAll(node => Object.is(node.type, 'AccessibleStatus'))
      .map(node => node.props.message),
  ];
}

export function resetDataExportHarness(): void {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  state.access = { enabled: true };
  state.accessPending = false;
  state.accessError = false;
  state.exports = [];
  state.listError = false;
  state.listEnabled = undefined;
  state.mutations = {};
  state.calls = [];
  state.pending = '';
  state.toastError.mockClear();
}
