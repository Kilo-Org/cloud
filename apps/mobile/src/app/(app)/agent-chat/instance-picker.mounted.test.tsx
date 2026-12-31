/* eslint-disable max-lines -- the full react-native + FlashList mock harness stays inline so the picker's list contract reads as one screen */

// Instance picker list contract: the instances query must poll every 10s and
// never ask TanStack Query for a focus refetch (a poll tick and a foreground
// return would otherwise fire two `activeSessions.listInstances` calls at the
// same moment), and the Cloud Agent header plus the instance rows must render
// through the FlashList the picker now uses.

import { createElement, type EffectCallback, Fragment, type ReactNode, useEffect } from 'react';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, TestRenderer } from '@/test/renderer';
import { createTestQueryClient } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import InstancePickerScreen from './instance-picker';
import { i18n } from '@/i18n';

import { type InstancePickerInstance } from '@/lib/picker-bridge';
import { REMOTE_INSTANCE_LIST_STALE_TIME_MS } from '@/lib/resolve-live-instance';

const fetchInstances = vi.hoisted(() =>
  vi.fn<() => Promise<{ instances: InstancePickerInstance[] }>>()
);
const queryOptionsCalls = vi.hoisted(() => [] as Record<string, unknown>[]);
const bridge = vi.hoisted(() => ({
  currentValue: null as InstancePickerInstance | null,
  pendingComputer: false,
  onSelect: vi.fn(),
}));
const insets = vi.hoisted(() => ({ top: 0, bottom: 0, left: 0, right: 0 }));
const router = vi.hoisted(() => ({ back: vi.fn() }));
const focusEffect = vi.hoisted(() => ({
  callback: null as EffectCallback | null,
}));

// FlatList and FlashList both render through a callback, so a host-string mock
// would drop every row and the ListHeaderComponent. This mock mirrors the real
// list: rows via renderItem, the header always, and the empty component only
// when the data is empty — which lets the test assert the Cloud Agent row and
// the instance rows are rendered through FlashList.
const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly { key: string }[];
      renderItem?: (info: { item: { key: string }; index: number }) => ReactNode;
      keyExtractor?: (item: { key: string }) => string;
      ListHeaderComponent?: ReactNode;
      ListEmptyComponent?: ReactNode;
    }) => {
      const rows = props.data.map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item) : String(index) },
          props.renderItem ? props.renderItem({ item, index }) : null
        )
      );
      const empty = props.data.length === 0 ? props.ListEmptyComponent : null;
      return createElement('FlashList', props, props.ListHeaderComponent, ...rows, empty);
    }
);

vi.mock('react-native', () => ({
  FlatList: 'FlatList',
  Platform: { OS: 'android' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  BackHandler: {
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('expo-router', () => ({
  useRouter: () => router,
  useNavigation: () => ({ isFocused: () => true }),
  useFocusEffect: (effect: EffectCallback) => {
    // The route focus effect runs on mount and clears the bridge on unmount.
    focusEffect.callback = effect;
    useEffect(effect, [effect]);
  },
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => insets,
}));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/icons', () => ({
  RefreshCw: 'RefreshCw',
  Check: 'Check',
  Cloud: 'Cloud',
  Info: 'Info',
  Server: 'Server',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#fff', foreground: '#000', primary: '#ff0' }),
}));
vi.mock('@/lib/route-registry', () => ({
  instancePickerSlot: {
    get: () => bridge,
    clear: vi.fn(),
  },
  UNFENCED_ROUTE_KEY: 'unscoped',
  useRouteRegistry: vi.fn(),
}));
// Capture the options the picker hands to the instances query, then serve the
// query from this test's fetch mock so `useQuery` receives the real object.
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    activeSessions: {
      listInstances: {
        queryOptions: (_input: undefined, options: Record<string, unknown>) => {
          queryOptionsCalls.push(options);
          return {
            queryKey: ['instance-picker'],
            queryFn: fetchInstances,
            ...options,
          };
        },
      },
    },
  }),
}));

const CLI_INSTANCE: InstancePickerInstance = {
  connectionId: 'cli-1',
  name: 'laptop',
  projectName: 'kilo',
  kind: 'cli',
  startedAt: null,
  gitBranch: null,
};
const REMOTE_INSTANCE: InstancePickerInstance = {
  connectionId: 'remote-1',
  name: 'workbench',
  projectName: 'site',
  kind: 'remote',
  startedAt: null,
  gitBranch: null,
};

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function textOf(root: TestRenderer.ReactTestInstance): string {
  return findByType(root, 'Text')
    .flatMap(node => node.children.filter(child => typeof child === 'string'))
    .join('\n');
}

function radios(root: TestRenderer.ReactTestInstance): TestRenderer.ReactTestInstance[] {
  return findByType(root, 'Pressable').filter(
    node => (node.props as { accessibilityRole?: string }).accessibilityRole === 'radio'
  );
}

/** The one radio row whose accessible name contains `text`, or undefined. */
function radioFor(
  root: TestRenderer.ReactTestInstance,
  text: string
): TestRenderer.ReactTestInstance | undefined {
  return radios(root).find(node => {
    const props: unknown = node.props;
    return (
      props !== null &&
      typeof props === 'object' &&
      'accessibilityLabel' in props &&
      String(props.accessibilityLabel).includes(text)
    );
  });
}

/**
 * React Query notifies its observers through its scheduler, so a single
 * microtask flush does not settle a fetch. Yield to the macrotask queue a few
 * turns inside `act` so the query state lands before the test asserts.
 */
async function settle(): Promise<void> {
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
 * Mount the screen and flush the query. A fresh client per mount keeps one
 * test's cached instances out of the next unless the caller supplies a client.
 */
async function mount(suppliedClient?: QueryClient): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  const queryClient = suppliedClient ?? createTestQueryClient();
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(InstancePickerScreen)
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

/** Run the route focus effect again, as Expo Router does on a later focus. */
async function refocus(): Promise<void> {
  await act(() => {
    const cleanup = focusEffect.callback?.();
    if (typeof cleanup === 'function') {
      cleanup();
    }
  });
  await settle();
}

/** The FlashList the success state renders, so a test can inspect its list props. */
function flashListOf(root: TestRenderer.ReactTestInstance): {
  props: { contentContainerStyle?: { paddingBottom?: number } };
} {
  const list = findByType(root, 'FlashList')[0];
  if (!list) {
    throw new Error('FlashList not found');
  }
  return list as { props: { contentContainerStyle?: { paddingBottom?: number } } };
}

describe('InstancePickerScreen list', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    fetchInstances.mockReset().mockResolvedValue({ instances: [CLI_INSTANCE, REMOTE_INSTANCE] });
    queryOptionsCalls.length = 0;
    bridge.currentValue = CLI_INSTANCE;
    bridge.pendingComputer = false;
    bridge.onSelect.mockClear();
    router.back.mockClear();
    insets.bottom = 0;
    focusEffect.callback = null;
  });

  it('fetches instances once when opening with a cold cache', async () => {
    const renderer = await mount();

    expect(fetchInstances).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('fetches instances once when opening with a stale cached list', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['instance-picker'], { instances: [CLI_INSTANCE] });
    now += REMOTE_INSTANCE_LIST_STALE_TIME_MS;
    const renderer = await mount(queryClient);

    expect(fetchInstances).toHaveBeenCalledTimes(1);
    nowSpy.mockRestore();

    act(() => {
      renderer.unmount();
    });
  });

  it('fetches instances once when opening with an invalidated cached list', async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['instance-picker'], { instances: [CLI_INSTANCE] });
    await queryClient.invalidateQueries({ queryKey: ['instance-picker'], refetchType: 'none' });
    const renderer = await mount(queryClient);

    expect(fetchInstances).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('does not fetch when opening with a fresh cached list', async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(['instance-picker'], { instances: [CLI_INSTANCE] });
    const renderer = await mount(queryClient);

    expect(fetchInstances).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });

  it('reads freshness at focus time, skipping a focus inside the window and refetching after it', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const renderer = await mount();
    expect(fetchInstances).toHaveBeenCalledTimes(1);

    now += REMOTE_INSTANCE_LIST_STALE_TIME_MS - 1_000;
    await refocus();
    expect(fetchInstances).toHaveBeenCalledTimes(1);

    now += 1_001;
    await refocus();
    expect(fetchInstances).toHaveBeenCalledTimes(2);
    nowSpy.mockRestore();

    act(() => {
      renderer.unmount();
    });
  });

  it('polls the instances query and never asks for a window-focus refetch', async () => {
    const renderer = await mount();

    expect(queryOptionsCalls.length).toBeGreaterThan(0);
    for (const options of queryOptionsCalls) {
      expect(options.refetchInterval).toBe(10_000);
      expect(options.refetchOnWindowFocus ?? false).toBe(false);
      expect(options.staleTime).toBe(REMOTE_INSTANCE_LIST_STALE_TIME_MS);
    }

    act(() => {
      renderer.unmount();
    });
  });

  it('renders the Cloud Agent header and the instance rows through FlashList', async () => {
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(1);
    expect(findByType(renderer.root, 'FlatList')).toHaveLength(0);
    const text = textOf(renderer.root);
    expect(text).toContain('Cloud Agent');
    expect(text).toContain('laptop');
    expect(text).toContain('workbench');
    // One radio for the Cloud Agent row plus one per instance.
    expect(radios(renderer.root)).toHaveLength(3);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the Cloud Agent row and the empty card in FlashList for zero instances', async () => {
    fetchInstances.mockResolvedValue({ instances: [] });
    const renderer = await mount();

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(1);
    expect(textOf(renderer.root)).toContain('Cloud Agent');
    // The empty card is the list's ListEmptyComponent, so it only renders
    // through FlashList when the instance data is an empty array.
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(1);
    expect(radios(renderer.root)).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('clears the gesture bar with the detail-screen floor, not the raw inset', async () => {
    // A zero reported bottom inset: the floor still keeps the sheet's bottom
    // action above the Android gesture navigation bar.
    insets.bottom = 0;
    const renderer = await mount();

    const style = flashListOf(renderer.root).props.contentContainerStyle;
    expect(style?.paddingBottom).toBe(32);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps a reported bottom inset larger than the floor', async () => {
    insets.bottom = 34;
    const renderer = await mount();

    const style = flashListOf(renderer.root).props.contentContainerStyle;
    expect(style?.paddingBottom).toBe(50);

    act(() => {
      renderer.unmount();
    });
  });

  it('marks no row checked while the pending computer target owns the form', async () => {
    bridge.currentValue = null;
    bridge.pendingComputer = true;
    const renderer = await mount();

    // Every radio renders unchecked: the Cloud Agent default is not the
    // current target, and no instance row is bound either.
    for (const radio of radios(renderer.root)) {
      expect(radio.props.accessibilityState).toMatchObject({ checked: false });
    }

    act(() => {
      renderer.unmount();
    });
  });

  it('checks the row for the same computer after its connection id changes', async () => {
    // The form's target is the row it held when it opened: a host that
    // rebooted reconnects its CLI under a new connectionId with the same name
    // and project, so an identifier-only match would mark no row at all.
    bridge.currentValue = { ...CLI_INSTANCE, connectionId: 'cli-before-reboot' };
    const renderer = await mount();

    const laptop = radioFor(renderer.root, CLI_INSTANCE.name);
    expect(laptop).toBeDefined();
    expect(laptop?.props.accessibilityState).toMatchObject({ checked: true });
    // The Cloud Agent row is not the target the form shows.
    expect(
      radioFor(renderer.root, i18n.t('agentChat.instancePicker.runOnCloudAgent'))
    ).toBeDefined();
    expect(
      radioFor(renderer.root, i18n.t('agentChat.instancePicker.runOnCloudAgent'))?.props
        .accessibilityState
    ).toMatchObject({ checked: false });

    act(() => {
      renderer.unmount();
    });
  });

  it('checks no row when the form target left the live list', async () => {
    // The chosen computer is gone: its row cannot be marked, and the Cloud
    // Agent is not what the form runs on either.
    bridge.currentValue = CLI_INSTANCE;
    fetchInstances.mockResolvedValue({ instances: [REMOTE_INSTANCE] });
    const renderer = await mount();

    for (const radio of radios(renderer.root)) {
      expect(radio.props.accessibilityState).toMatchObject({ checked: false });
    }

    act(() => {
      renderer.unmount();
    });
  });

  it('dismisses from the header Cancel without reporting a pick', async () => {
    const renderer = await mount();
    const [sheet] = findByType(renderer.root, 'SheetHeader');
    if (!sheet) {
      throw new Error('The picker sheet did not mount');
    }
    const props = sheet.props as { onCancel?: () => void };
    const cancel = props.onCancel;
    expect(typeof cancel).toBe('function');

    act(() => {
      cancel?.();
    });

    expect(router.back).toHaveBeenCalledTimes(1);
    expect(bridge.onSelect).not.toHaveBeenCalled();

    act(() => {
      renderer.unmount();
    });
  });
});
