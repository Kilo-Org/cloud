import { createElement, Fragment, type ReactNode } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import BranchPickerScreen from './branch-picker';
import { type BranchPickerBridge } from '@/lib/picker-bridge';

const router = vi.hoisted(() => ({ back: vi.fn() }));
const slot = vi.hoisted(() => ({ bridge: undefined as BranchPickerBridge | undefined }));
// The mounted viewport keeps only the first window of rows; the branch picker
// must hand its rows to this virtualized list instead of eagerly mounting
// every branch.
const FLASH_LIST_VIEWPORT_ROWS = 12;

const flashListMock = vi.hoisted(
  () =>
    (props: {
      data?: (string | undefined)[];
      renderItem?: (info: { item: string | undefined; index: number }) => ReactNode;
      keyExtractor?: (item: string | undefined, index: number) => string;
      ListHeaderComponent?: ReactNode;
    }) => {
      const visible = (props.data ?? []).slice(0, FLASH_LIST_VIEWPORT_ROWS);
      return createElement(
        'FlashList',
        props,
        props.ListHeaderComponent,
        ...visible.map((item, index) =>
          createElement(
            Fragment,
            { key: props.keyExtractor?.(item, index) ?? index },
            props.renderItem?.({ item, index }) ?? null
          )
        )
      );
    }
);

vi.mock('@shopify/flash-list', () => ({ FlashList: flashListMock }));

vi.mock('expo-router', () => ({
  useRouter: () => router,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/picker-sheet', () => ({
  // The fake shell renders the header contract (title + both dismiss
  // controls) and the rows below it, so a test can assert the header
  // controls and the rows in one tree.
  PickerSheet: (props: {
    title: string;
    onDone: () => void;
    onCancel?: () => void;
    expired?: boolean;
    scrollable?: boolean;
    children?: React.ReactNode;
  }) =>
    createElement(
      'PickerSheet',
      {
        title: props.title,
        expired: props.expired === true,
        scrollable: props.scrollable,
        onCancel: props.onCancel,
        onDone: props.onDone,
      },
      props.children
    ),
}));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return { Text: 'Text', TextClassContext: React.createContext<string | undefined>(undefined) };
});
vi.mock('@/components/ui/icons', () => ({ Check: 'Check' }));
// The shared row's selection tick reaches `expo-haptics`, whose entry loads the
// Expo async-require runtime (`__DEV__`) that this plain Node project cannot
// evaluate. Haptics are decoration; the stub keeps the press behavior.
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ background: '#ffffff', primary: '#0a84ff' }),
}));
vi.mock('@/lib/route-registry', () => ({
  UNFENCED_ROUTE_KEY: 'unscoped',
  useRouteRegistry: vi.fn(),
  branchPickerSlot: {
    get: () => slot.bridge,
    clear: vi.fn(),
  },
}));

function texts(renderer: TestRenderer.ReactTestRenderer): string[] {
  return renderer.root
    .findAllByType('Text' as never)
    .flatMap(node => node.children)
    .filter((child): child is string => typeof child === 'string');
}

function branchLabel(branch: string): string {
  return i18n.t('agentChat.newSession.branchAccessibility', { label: branch });
}

function branchRow(renderer: TestRenderer.ReactTestRenderer, branch: string) {
  return renderer.root.findAll(
    node =>
      node.props.accessibilityLabel === branchLabel(branch) &&
      typeof node.props.onPress === 'function'
  )[0];
}

function flashListOf(renderer: TestRenderer.ReactTestRenderer) {
  const [list] = renderer.root.findAll(node => String(node.type) === 'FlashList');
  if (!list) {
    throw new Error('The branch picker did not mount a FlashList');
  }
  return list;
}

/** Fire a node's `onPress`, the way a tap would. */
function press(node: TestRenderer.ReactTestInstance | undefined) {
  act(() => {
    (node?.props.onPress as (() => void) | undefined)?.();
  });
}

/** Mount the screen inside act, so i18n's subscription settles inside it. */
function mount(): TestRenderer.ReactTestRenderer {
  const ref: { current: TestRenderer.ReactTestRenderer | null } = { current: null };
  act(() => {
    ref.current = TestRenderer.create(createElement(BranchPickerScreen));
  });
  const created = ref.current;
  if (created === null) {
    throw new Error('the branch picker route did not render');
  }
  return created;
}

function setBridge(overrides: Partial<BranchPickerBridge> = {}) {
  slot.bridge = {
    branches: ['main', 'release/2.0'],
    defaultBranch: 'main',
    selectedBranch: 'main',
    truncated: false,
    onSelect: vi.fn(() => undefined),
    ...overrides,
  };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  slot.bridge = undefined;
  router.back.mockClear();
});

describe('BranchPickerScreen', () => {
  it('renders the header shell with both dismiss controls and one row per branch', () => {
    setBridge();
    const renderer = mount();

    const shell = renderer.root.findByType('PickerSheet' as never);
    expect(shell.props.title).toBe(i18n.t('agentChat.newSession.branchPickerTitle'));
    expect(typeof shell.props.onCancel).toBe('function');
    expect(typeof shell.props.onDone).toBe('function');

    expect(branchRow(renderer, 'main')).toBeDefined();
    expect(branchRow(renderer, 'release/2.0')).toBeDefined();
  });

  it('marks the provider default row and the selected row', () => {
    setBridge({ selectedBranch: 'release/2.0' });
    const renderer = mount();

    expect(texts(renderer)).toContain(i18n.t('agentChat.newSession.branchDefault'));
    expect(branchRow(renderer, 'release/2.0')?.props.accessibilityState).toEqual({
      selected: true,
      disabled: false,
    });
    expect(branchRow(renderer, 'main')?.props.accessibilityState).toEqual({
      selected: false,
      disabled: false,
    });
  });

  it('hands the picked branch name back and dismisses', () => {
    const onSelect = vi.fn(() => undefined);
    setBridge({ onSelect });
    const renderer = mount();

    press(branchRow(renderer, 'release/2.0'));

    expect(onSelect).toHaveBeenCalledWith('release/2.0');
    expect(router.back).toHaveBeenCalledTimes(1);
  });

  it('hands the default branch name back too — the trigger owns the override decision', () => {
    const onSelect = vi.fn(() => undefined);
    setBridge({ onSelect });
    const renderer = mount();

    press(branchRow(renderer, 'main'));

    expect(onSelect).toHaveBeenCalledWith('main');
  });

  it('keeps both ends of a long branch name so names that share a prefix stay distinguishable', () => {
    const branch =
      '89-validate-all-maintainers-are-represented-in-maintainers-and-reviewers-الذكية-لإدارة';
    setBridge({ branches: [branch, 'main'], defaultBranch: 'main', selectedBranch: 'main' });
    const renderer = mount();

    const row = branchRow(renderer, branch);
    if (!row) {
      throw new Error('The long branch row did not mount');
    }
    // One line with the middle ellipsis: the head (the ticket number) and the
    // tail that tells one branch from its siblings both stay visible, so the
    // row never cuts the distinguishing end.
    const name = row.findAll(node => String(node.type) === 'Text')[0];
    expect(name?.props.children).toBe(branch);
    expect(name?.props.numberOfLines).toBe(1);
    expect(name?.props.ellipsizeMode).toBe('middle');
  });

  it('says the list is incomplete when the provider holds more branches', () => {
    setBridge({ truncated: true });
    const renderer = mount();

    expect(texts(renderer)).toContain(i18n.t('agentChat.newSession.branchListIncomplete'));
    expect(flashListOf(renderer).props.ListHeaderComponent).toBeTruthy();
  });

  it('says nothing about truncation when the list is the whole repository', () => {
    setBridge();
    const renderer = mount();

    expect(texts(renderer)).not.toContain(i18n.t('agentChat.newSession.branchListIncomplete'));
    expect(flashListOf(renderer).props.ListHeaderComponent).toBeUndefined();
  });

  it('virtualizes rows in a direct-child FlashList of the non-scrolling sheet', () => {
    setBridge();
    const renderer = mount();

    const shell = renderer.root.findByType('PickerSheet' as never);
    expect(shell.props.scrollable).toBe(false);
    const list = flashListOf(renderer);
    // Skip the mocked FlashList component fiber so this asserts the host parent:
    // the list must be a direct child of the non-scrolling sheet, not a View.
    let parent = list.parent;
    while (parent && typeof parent.type !== 'string') {
      parent = parent.parent;
    }
    expect(String(parent?.type)).toBe('PickerSheet');
    expect(parent?.props).toMatchObject({ scrollable: false });
    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
  });

  it('mounts only the visible viewport of rows on a large branch list', () => {
    setBridge({
      branches: Array.from({ length: 400 }, (_, index) => `branch-${index}`),
      truncated: true,
    });
    const renderer = mount();

    const rows = renderer.root.findAll(
      node => String(node.type) === 'Pressable' && typeof node.props.accessibilityLabel === 'string'
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.length).toBeLessThanOrEqual(FLASH_LIST_VIEWPORT_ROWS);
    expect(rows.length).toBeLessThan(400);
  });

  it('guards the list callbacks against an undefined row', () => {
    setBridge();
    const renderer = mount();
    const list = flashListOf(renderer);
    const keyExtractor = list.props.keyExtractor as (
      item: string | undefined,
      index: number
    ) => string;
    const renderItem = list.props.renderItem as (info: {
      item: string | undefined;
      index: number;
    }) => ReactNode;

    expect(keyExtractor(undefined, 5)).toBe('5');
    expect(renderItem({ item: undefined, index: 5 })).toBeNull();
  });

  it('dismisses from the header Cancel without reporting a pick', () => {
    const onSelect = vi.fn(() => undefined);
    setBridge({ onSelect });
    const renderer = mount();

    const shell = renderer.root.findByType('PickerSheet' as never);
    act(() => {
      (shell.props.onCancel as () => void)();
    });

    expect(router.back).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('renders the standard expired shell when the slot is gone', () => {
    const renderer = mount();

    const shell = renderer.root.findByType('PickerSheet' as never);
    expect(shell.props.expired).toBe(true);
    expect(shell.props.scrollable).toBe(false);
    expect(typeof shell.props.onCancel).toBe('function');
    expect(texts(renderer)).not.toContain('main');
  });

  it('dismisses the expired shell from the header Cancel without reporting a pick', () => {
    const onSelect = vi.fn(() => undefined);
    setBridge({ onSelect });
    slot.bridge = undefined;
    const renderer = mount();

    const shell = renderer.root.findByType('PickerSheet' as never);
    expect(shell.props.expired).toBe(true);
    const cancel = shell.props.onCancel as () => void;

    act(() => {
      cancel();
    });

    expect(router.back).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });
});
