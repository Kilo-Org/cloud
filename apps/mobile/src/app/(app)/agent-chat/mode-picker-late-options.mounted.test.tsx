// The selector publishes its bridge when the picker opens, but profile-agent
// custom modes can resolve while the sheet is already mounted. The picker must
// follow the route slot so the newly loaded custom row appears without closing
// and reopening the sheet.
import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import ModePickerScreen from './mode-picker';
import { NavigationContext } from '@/lib/navigation/navigation-context';

type TestBridge = {
  currentValue: string;
  onSelect: (mode: string) => void;
  customOptions?: { value: string; label: string; description: string }[];
};

const slot = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const state: { current: TestBridge } = {
    current: { currentValue: 'code', onSelect: () => undefined, customOptions: [] },
  };
  return {
    state,
    listeners,
    get: () => state.current,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (bridge: TestBridge) => {
      state.current = bridge;
      for (const listener of listeners) {
        listener();
      }
    },
  };
});
const router = vi.hoisted(() => ({ back: vi.fn() }));
const navigation = vi.hoisted(() => ({ isFocused: () => true }));

const flashListMock = vi.hoisted(
  () =>
    (props: {
      data: readonly { value: string }[];
      renderItem?: (info: { item: { value: string }; index: number }) => ReactNode;
    }) =>
      createElement(
        'FlashList',
        null,
        props.data.map((item, index) =>
          createElement(
            Fragment,
            { key: item.value },
            props.renderItem ? props.renderItem({ item, index }) : null
          )
        )
      )
);

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
  I18nManager: { isRTL: false, getConstants: () => ({ isRTL: false }) },
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('expo-router', () => ({
  useRouter: () => router,
  useLocalSearchParams: () => ({}),
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/icons', () => ({
  Bot: 'Icon',
  Bug: 'Icon',
  Check: 'Icon',
  Code: 'Icon',
  HelpCircle: 'Icon',
  Info: 'Icon',
  NotebookPen: 'Icon',
  Workflow: 'Icon',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#fff', foreground: '#000', primary: '#f00' }),
}));
vi.mock('@/lib/route-registry', () => ({
  modePickerSlot: {
    get: slot.get,
    subscribe: slot.subscribe,
    clear: vi.fn(),
  },
  UNFENCED_ROUTE_KEY: 'unscoped',
  useRouteRegistry: vi.fn(),
}));

async function mount(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(
        NavigationContext.Provider,
        { value: navigation as never },
        createElement(ModePickerScreen)
      )
    );
    await Promise.resolve();
  });
  if (!ref.current) {
    throw new Error('route did not render');
  }
  return ref.current;
}

describe('ModePickerScreen late custom mode publication', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    slot.state.current = { currentValue: 'code', onSelect: () => undefined, customOptions: [] };
  });

  it('renders a custom mode row published after the sheet mounts', async () => {
    const renderer = await mount();
    expect(
      renderer.root.findAll(
        node => String(node.type) === 'Pressable' && node.props.accessibilityLabel === 'Reviewer'
      )
    ).toHaveLength(0);

    act(() => {
      slot.publish({
        currentValue: 'code',
        onSelect: () => undefined,
        customOptions: [
          { value: 'reviewer', label: 'Reviewer', description: 'Reviews changed code' },
        ],
      });
    });

    expect(
      renderer.root.findAll(
        node =>
          String(node.type) === 'Pressable' &&
          node.props.accessibilityLabel === 'Reviewer: Reviews changed code'
      )
    ).toHaveLength(1);

    act(() => {
      renderer.unmount();
    });
  });
});
