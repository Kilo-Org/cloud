/* eslint-disable max-lines -- The repository and model pickers' search, alignment and centering contracts share one mount harness. */
import {
  act,
  createElement,
  type EffectCallback,
  Fragment,
  type ReactNode,
  useEffect,
} from 'react';
import { renderWithProviders } from '@/test/render-with-providers';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import RepoPickerScreen from '@/app/(app)/agent-chat/repo-picker';
import { ModelPickerContent } from '@/components/agents/model-picker-content';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { type RepoOption } from '@/lib/picker-bridge';
import { modelPickerSlot, repoPickerSlot, UNFENCED_ROUTE_KEY } from '@/lib/route-registry';
import { i18n } from '@/i18n';

// Live so a test can flip the interface direction before it mounts; the input
// alignment helper reads `I18nManager.isRTL` when it composes the style.
const i18nManager = vi.hoisted(() => ({ isRTL: false }));
// The one token the picker's search input passes inline; the assertions read
// the same value the mock hands the component.
const theme = vi.hoisted(() => ({ foreground: '#111111' }));

vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
// The model picker renders its rows through FlashList v2; this stub renders
// each row through the real `renderItem` so the suite sees the row hosts.
vi.mock('@shopify/flash-list', () => ({
  FlashList: (props: {
    data?: { key?: string }[];
    keyExtractor?: (item: { key?: string } | undefined, index: number) => string;
    renderItem: (info: { item: { key?: string }; index: number }) => ReactNode;
    ListHeaderComponent?: ReactNode;
    ListFooterComponent?: ReactNode;
    ref?: unknown;
  }) =>
    createElement(
      'FlashList',
      { ...props, ref: undefined },
      props.ListHeaderComponent ?? null,
      (props.data ?? []).map((item, index) =>
        createElement(
          Fragment,
          { key: props.keyExtractor?.(item, index) ?? index },
          props.renderItem({ item, index })
        )
      ),
      props.ListFooterComponent ?? null
    ),
}));
vi.mock('react-native', () => ({
  FlatList: 'FlatList',
  I18nManager: i18nManager,
  Keyboard: { dismiss: () => undefined },
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  TextInput: 'TextInput',
  View: 'View',
  // EmptyState reads the scheme for its dark disc and glyph ink.
  useColorScheme: () => 'light',
  BackHandler: {
    addEventListener: vi.fn(() => ({ remove: vi.fn() })),
  },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn() }),
  useNavigation: () => ({ isFocused: () => true }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: (effect: EffectCallback) => {
    useEffect(effect, [effect]);
  },
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Check: 'Check',
  Info: 'Info',
  Lock: 'Lock',
  Plug: 'Plug',
  Search: 'Search',
  SearchX: 'SearchX',
  Unlock: 'Unlock',
  X: 'X',
}));
vi.mock('@/components/agents/model-selector', () => ({
  ModelPickerOptionRow: 'ModelPickerOptionRow',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: theme.foreground }),
  useMutedDisabledInk: () => theme.foreground,
}));
vi.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => ({ favorites: [], addFavorite: vi.fn(), removeFavorite: vi.fn() }),
}));

const model: SessionModelOption = {
  id: 'model-1',
  displayId: 'model-1',
  name: 'Test model',
  variants: [],
  isPreferred: false,
  showGatewayMetadata: false,
};
const repo: RepoOption = { platform: 'github', fullName: 'org/repo', isPrivate: false };

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  i18nManager.isRTL = false;
  modelPickerSlot.set(UNFENCED_ROUTE_KEY, {
    options: [model],
    currentValue: '',
    currentVariant: '',
    acceptsVariant: true,
    selectionScope: {
      sessionId: UNFENCED_ROUTE_KEY,
      ownerConnectionId: null,
      protocol: 'unknown',
      catalogGenerationIdentity: null,
    },
    isSelectionCurrent: () => true,
    onSelect: vi.fn<() => void>(),
  });
  repoPickerSlot.set(UNFENCED_ROUTE_KEY, {
    repositories: [repo],
    sections: [{ key: 'github', titleKey: 'common.github', repos: [repo] }],
    // The picker keys its Bitbucket note on the scope the ROWS were loaded
    // under, not on the app's global organization selection.
    organizationId: null,
    currentValue: '',
    onSelect: vi.fn<() => void>(),
  });
});

describe('repository picker Bitbucket scope note', () => {
  const note = 'Bitbucket is available for organizations only.';

  it('explains the Personal limitation without a retry action', async () => {
    const renderer = await mount(RepoPickerScreen);
    expect(hosts(renderer, 'Text').some(node => node.props.children === note)).toBe(true);
    expect(repoRows(renderer)).toHaveLength(1);
  });

  it.each(['recents', 'no-bitbucket-rows'] as const)(
    'does not claim Bitbucket is unavailable to an organization with %s',
    async kind => {
      const onSelect = vi.fn<() => void>();
      const repositories: RepoOption[] =
        kind === 'recents'
          ? [{ platform: 'bitbucket', fullName: 'workspace/repo', isPrivate: true }]
          : [repo];
      const sections =
        kind === 'recents'
          ? [
              {
                key: 'recents' as const,
                titleKey: 'agentChat.newSession.recentlyUsed',
                repos: repositories,
              },
            ]
          : [{ key: 'github' as const, titleKey: 'common.github', repos: repositories }];
      repoPickerSlot.set(UNFENCED_ROUTE_KEY, {
        repositories,
        sections,
        organizationId: 'org-1',
        currentValue: '',
        onSelect,
      });
      const renderer = await mount(RepoPickerScreen);
      expect(hosts(renderer, 'Text').some(node => node.props.children === note)).toBe(false);
      expect(repoRows(renderer)).toHaveLength(1);
      if (kind === 'recents') {
        const row = renderer.root.findByProps({ accessibilityLabel: 'Bitbucket workspace/repo' });
        act(() => {
          (row.props.onPress as () => void)();
        });
        expect(onSelect).toHaveBeenCalledWith('bitbucket:workspace/repo');
      }
    }
  );

  it('hides the Personal note while searching, even when repositories match', async () => {
    const renderer = await mount(RepoPickerScreen);
    const input = hosts(renderer, 'TextInput')[0];
    if (!input) {
      throw new Error('Picker search input did not mount');
    }
    const changeSearch = input.props.onChangeText as (text: string) => void;
    // The filtered list trails the input through `useDeferredValue`: a plain
    // sync `act()` can return before that low-priority render commits, so the
    // assertion below would race the deferred value instead of reading it.
    await act(async () => {
      changeSearch('org/repo');
      await Promise.resolve();
    });
    expect(repoRows(renderer)).toHaveLength(1);
    expect(hosts(renderer, 'Text').some(node => node.props.children === note)).toBe(false);
    await act(async () => {
      changeSearch('');
      await Promise.resolve();
    });
    expect(hosts(renderer, 'Text').some(node => node.props.children === note)).toBe(true);
  });
});

describe('repository picker search placeholder', () => {
  const copy = 'Search repositories...';

  it('renders a single tail-ellipsized line instead of a wrapping native hint', async () => {
    const renderer = await mount(RepoPickerScreen);
    const input = hosts(renderer, 'TextInput')[0];
    if (!input) {
      throw new Error('Picker search input did not mount');
    }
    // The native hint is what Android lays out at the field width with no line
    // cap, wrapping onto a second line the fixed-height field then clips.
    expect(input.props.placeholder).toBeUndefined();

    const placeholder = hosts(renderer, 'Text').find(node => node.props.children === copy);
    if (!placeholder) {
      throw new Error('Search placeholder overlay did not mount');
    }
    expect(placeholder.props.numberOfLines).toBe(1);
    expect(placeholder.props.ellipsizeMode).toBe('tail');
    expect(placeholder.parent?.props.pointerEvents).toBe('none');

    const changeSearch = input.props.onChangeText as (text: string) => void;
    act(() => {
      changeSearch('org/repo');
    });
    expect(hosts(renderer, 'Text').some(node => node.props.children === copy)).toBe(false);
  });
});

describe('picker search alignment follows the interface direction', () => {
  const cases = [
    { name: 'model', Component: ModelPickerContent },
    { name: 'repository', Component: RepoPickerScreen },
  ];

  it.each(cases)(
    'right-aligns the $name search input content in a right-to-left interface',
    async ({ Component }) => {
      i18nManager.isRTL = true;
      const renderer = await mount(Component);
      const input = hosts(renderer, 'TextInput')[0];
      if (!input) {
        throw new Error('Picker search input did not mount');
      }
      expect(inputStyle(input).textAlign).toBe('right');
    }
  );

  it.each(cases)(
    'leaves the $name search input content unaligned in a left-to-right interface',
    async ({ Component }) => {
      i18nManager.isRTL = false;
      const renderer = await mount(Component);
      const input = hosts(renderer, 'TextInput')[0];
      if (!input) {
        throw new Error('Picker search input did not mount');
      }
      expect(inputStyle(input).textAlign).toBeUndefined();
    }
  );
});

describe('repository picker query alignment', () => {
  function searchInput(renderer: Awaited<ReturnType<typeof mount>>) {
    const input = hosts(renderer, 'TextInput')[0];
    if (!input) {
      throw new Error('Picker search input did not mount');
    }
    return input;
  }

  it('aligns the typed query to the field start edge in RTL', async () => {
    // `textAlign: 'auto'` resolves against the first strong character, so a
    // Latin query stays at the left edge while the clear and search controls
    // sit at the right, leaving a dead gap between them.
    i18nManager.isRTL = true;
    const renderer = await mount(RepoPickerScreen);
    const style = inputStyle(searchInput(renderer));
    expect(style.textAlign).toBe('right');
    expect(style.color).toBe(theme.foreground);
  });

  it('leaves the input alignment to the caller in LTR so English is unchanged', async () => {
    i18nManager.isRTL = false;
    const renderer = await mount(RepoPickerScreen);
    const style = inputStyle(searchInput(renderer));
    expect(style.color).toBe(theme.foreground);
    expect(style.textAlign).toBeUndefined();
  });
});

describe('model picker query alignment', () => {
  function searchInput(renderer: Awaited<ReturnType<typeof mount>>) {
    const input = hosts(renderer, 'TextInput')[0];
    if (!input) {
      throw new Error('Picker search input did not mount');
    }
    return input;
  }

  it('aligns the query and its native placeholder to the field start edge in RTL', async () => {
    // `textAlign: 'auto'` resolves against the first strong character, so a
    // Latin query and the Arabic placeholder stay at the left edge while the
    // clear and search controls sit at the right, leaving a dead gap between
    // them. The model picker had no alignment at all before this.
    i18nManager.isRTL = true;
    const renderer = await mount(ModelPickerContent);
    expect(inputStyle(searchInput(renderer)).textAlign).toBe('right');
  });

  it('leaves the input alignment to the caller in LTR so English is unchanged', async () => {
    i18nManager.isRTL = false;
    const renderer = await mount(ModelPickerContent);
    expect(inputStyle(searchInput(renderer)).textAlign).toBeUndefined();
  });
});

async function mount(Component: () => ReactNode) {
  const mounted = await renderWithProviders(createElement(Component));
  onTestFinished(mounted.unmount);
  return mounted.renderer;
}

function hosts(renderer: Awaited<ReturnType<typeof mount>>, type: string) {
  return renderer.root.findAll(node => node.type === type);
}

/** The repository rows: every Pressable but the search field's own clear control. */
function repoRows(renderer: Awaited<ReturnType<typeof mount>>) {
  return hosts(renderer, 'Pressable').filter(
    node => node.props.accessibilityLabel !== i18n.t('common.clearSearch')
  );
}

/** The style RN flattens an input's array to, or nothing when it carries none. */
function inputStyle(input: ReturnType<typeof hosts>[number]): Record<string, unknown> {
  const entries: unknown[] = [input.props.style];
  return Object.assign(
    {},
    ...entries.flat(Infinity).filter(entry => typeof entry === 'object' && entry !== null)
  );
}

// Both the model and repository pickers host their rows in a FlashList and
// manage their own scrolling (PickerSheet scrollable=false), so neither nests
// a shell ScrollView around its rows.
describe.each([
  {
    name: 'model',
    Component: ModelPickerContent,
    rowsOf: (renderer: Awaited<ReturnType<typeof mount>>) => hosts(renderer, 'FlashList'),
    hasShellScrollView: false,
  },
  {
    name: 'repository',
    Component: RepoPickerScreen,
    rowsOf: (renderer: Awaited<ReturnType<typeof mount>>) => hosts(renderer, 'FlashList'),
    hasShellScrollView: false,
  },
])('$name picker centering', ({ Component, rowsOf, hasShellScrollView }) => {
  it('keeps the search input and native header mounted when replacing the list', async () => {
    const renderer = await mount(Component);
    const input = hosts(renderer, 'TextInput')[0];
    const header = hosts(renderer, 'SheetHeader')[0];
    if (!input || !header) {
      throw new Error('Picker controls did not mount');
    }
    const group = header.parent;
    expect(group?.props.collapsable).toBe(false);
    expect(group?.findAll(node => node === input)).toHaveLength(1);
    expect(rowsOf(renderer).length).toBeGreaterThan(0);
    expect(hosts(renderer, 'CenteredState')).toHaveLength(0);

    const changeSearch = input.props.onChangeText as (text: string) => void;
    // The filtered list trails the input through `useDeferredValue`: a plain
    // sync `act()` can return before that low-priority render commits, so the
    // assertion below would race the deferred value instead of reading it.
    await act(async () => {
      changeSearch('no matching choice');
      await Promise.resolve();
    });
    expect(rowsOf(renderer)).toHaveLength(0);
    if (!hasShellScrollView) {
      expect(hosts(renderer, 'ScrollView')).toHaveLength(0);
    }
    expect(hosts(renderer, 'CenteredState')).toHaveLength(1);
    expect(hosts(renderer, 'TextInput')[0]).toBe(input);
    expect(hosts(renderer, 'SheetHeader')[0]).toBe(header);
    expect(header.parent).toBe(group);

    await act(async () => {
      changeSearch('');
      await Promise.resolve();
    });
    expect(rowsOf(renderer).length).toBeGreaterThan(0);
    expect(hosts(renderer, 'CenteredState')).toHaveLength(0);
    expect(hosts(renderer, 'TextInput')[0]).toBe(input);
    expect(header.parent).toBe(group);
  });

  it('centers an empty catalog without nesting a list', async () => {
    const modelBridge = modelPickerSlot.get(UNFENCED_ROUTE_KEY);
    const repoBridge = repoPickerSlot.get(UNFENCED_ROUTE_KEY);
    if (!modelBridge || !repoBridge) {
      throw new Error('Picker bridge is missing');
    }
    modelPickerSlot.set(UNFENCED_ROUTE_KEY, { ...modelBridge, options: [] });
    repoPickerSlot.set(UNFENCED_ROUTE_KEY, { ...repoBridge, repositories: [], sections: [] });
    const renderer = await mount(Component);
    expect(hosts(renderer, 'CenteredState')).toHaveLength(1);
    expect(hosts(renderer, 'FlashList')).toHaveLength(0);
    if (!hasShellScrollView) {
      expect(hosts(renderer, 'ScrollView')).toHaveLength(0);
    }
    expect(hosts(renderer, 'TextInput')).toHaveLength(1);
  });
});
