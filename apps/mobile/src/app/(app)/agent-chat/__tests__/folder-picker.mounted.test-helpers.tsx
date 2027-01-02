// Shared mount and mock harness for the folder-picker mounted suites. The
// hoisted mocks below are registered when this module evaluates, before the
// screen module it imports, so both suites observe the same environment.

import { createElement, Fragment, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { createTestQueryClient } from '@/test/render-with-providers';
import { vi } from 'vitest';

import { listDirectoriesOnConnection } from '@kilocode/cloud-agent-sdk/list-directories';

import FolderPickerScreen from '../folder-picker';
import { NavigationContext } from '@/lib/navigation/navigation-context';

const connection = vi.hoisted(() => ({
  isConnected: () => true,
  retryConnection: () => undefined,
}));
const folderPickerSlotClear = vi.hoisted(() => vi.fn());
const bridge = vi.hoisted(() => ({
  connectionId: 'conn-1',
  projectName: 'my-project',
  currentPath: '',
  onSelect: vi.fn(),
}));
// Reads through the live bridge object so a test can take it away (the slot
// is gone) without touching the shared mock's other callers. A test that
// flips the flag restores it, because nothing else resets it between tests.
const bridgeGone = vi.hoisted(() => ({ gone: false }));
const insets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));
const router = vi.hoisted(() => ({ back: vi.fn() }));
// Row count for every FlashList render, so a test can assert a cached restore
// never commits the empty/skeleton listing on its way to the cached rows.
const flashListRowCounts = vi.hoisted(() => [] as number[]);
// Live BackHandler harness: every armed listener registers here so a test can
// press hardware Back and observe exactly what the sheet's listener does.
const backHandlers = vi.hoisted(() => {
  const listeners = new Set<() => boolean>();
  return {
    listeners,
    press(): boolean[] {
      return [...listeners].map(listener => listener());
    },
  };
});
const navigation = vi.hoisted(() => {
  // `isFocused` reads through `state` so a listener that captured the function
  // still observes a later blur (the real context object is stable too).
  const state = { focused: true };
  return {
    state,
    isFocused: (): boolean => state.focused,
  };
});

// FlashList renders through a callback, so a host-string mock would drop every
// row and empty state. This mock mirrors the real list: rows via renderItem,
// the header only when there are rows, and the empty component only when the
// data is empty — which lets each phase assert its own content.
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly { name: string; path: string }[];
      renderItem?: (info: { item: { name: string; path: string }; index: number }) => ReactNode;
      keyExtractor?: (item: { name: string; path: string }) => string;
      ListHeaderComponent?: ReactNode;
      ListEmptyComponent?: ReactNode;
    }) => {
      flashListRowCounts.push(props.data.length);
      const rows = props.data.map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item) : String(index) },
          props.renderItem ? props.renderItem({ item, index }) : null
        )
      );
      const header = props.data.length > 0 ? props.ListHeaderComponent : null;
      const empty = props.data.length === 0 ? props.ListEmptyComponent : null;
      return createElement('FlashList', null, header, ...rows, empty);
    }
);

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-native', () => ({
  FlatList: 'FlatList',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  BackHandler: {
    addEventListener: (_event: string, listener: () => boolean) => {
      backHandlers.listeners.add(listener);
      return {
        remove: () => {
          backHandlers.listeners.delete(listener);
        },
      };
    },
  },
}));
vi.mock('expo-router', () => ({
  useRouter: () => router,
  useNavigation: () => navigation,
}));
vi.mock('expo-haptics', () => ({
  selectionAsync: vi.fn(),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => insets,
}));
vi.mock('react-i18next', () => ({
  // The app's real i18n module installs this plugin at import time; the hook
  // reads the active language through it, so the mock has to accept the
  // install the way the plugin does.
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
vi.mock('@/components/ui/icons', () => ({
  FolderOpen: 'FolderOpen',
  Info: 'Info',
  RotateCcw: 'RotateCcw',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#6b7280' }),
}));
vi.mock('@/lib/route-registry', () => ({
  folderPickerSlot: {
    get: () => (bridgeGone.gone ? undefined : bridge),
    clear: folderPickerSlotClear,
  },
  UNFENCED_ROUTE_KEY: 'unscoped',
  useRouteRegistry: vi.fn(),
}));
vi.mock('@/components/agents/user-web-connection-provider', () => ({
  useUserWebConnection: () => connection,
}));
vi.mock('@kilocode/cloud-agent-sdk/list-directories', () => ({
  listDirectoriesOnConnection: vi.fn(),
}));

export {
  bridge,
  bridgeGone,
  flashListRowCounts,
  folderPickerSlotClear,
  router,
  insets,
  backHandlers,
  navigation,
};

export const listFn = vi.mocked(listDirectoriesOnConnection);

export function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

export function propOf(instance: TestRenderer.ReactTestInstance | undefined, key: string): unknown {
  if (!instance) {
    return undefined;
  }
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props[key];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

/**
 * React Query notifies its observers through its scheduler, so a single
 * microtask flush does not settle a listing. Yield to the macrotask queue a
 * few turns inside `act` so the query state lands before the test asserts.
 */
export async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 3; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- each turn must flush the React Query observer notifications before the next
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    }
  });
}

/**
 * Mount the screen and flush the hook's resolved listing promise.
 *
 * `useListDirectories` reads through React Query, so the screen needs a
 * `QueryClientProvider`. A fresh client per mount keeps one test's cached
 * listing out of the next. The navigation context carries the shared focus
 * state the hardware Back listener reads.
 */
export async function mount(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  const queryClient = createTestQueryClient();
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(
        NavigationContext.Provider,
        { value: navigation as never },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(FolderPickerScreen)
        )
      )
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  await settle();
  return ref.current;
}

export function resetFolderPickerHarness(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  listFn.mockReset();
  bridge.onSelect.mockClear();
  bridge.currentPath = '';
  bridgeGone.gone = false;
  router.back.mockClear();
  flashListRowCounts.length = 0;
  folderPickerSlotClear.mockClear();
  insets.bottom = 0;
  backHandlers.listeners.clear();
  navigation.state.focused = true;
}
