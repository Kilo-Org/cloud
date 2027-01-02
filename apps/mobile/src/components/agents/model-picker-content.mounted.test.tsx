/* eslint-disable max-lines -- The picker's search, empty-state and bottom-inset contracts share one mount harness. */
import { createElement, type ReactNode, useEffect } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { useFocusEffect } from 'expo-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { FIELD_CLEAR_BOX_CLASS, ICON_TARGET_DP } from '@/lib/a11y/tap-target';
import { type SessionModelOption } from '@/lib/hooks/use-session-model-options';
import { type ModelPickerRow } from '@/lib/model-picker-rows';
import { type ModelPickerBridge } from '@/lib/picker-bridge';
import { compiledDimensions } from '@/test/native-dimensions';

import { ModelPickerContent } from './model-picker-content';

// Every search string that reached the list derivation. Recorded so a test can
// prove a superseded keystroke never drove the list, not merely that the final
// rows look right.
const buildSearchCalls = vi.hoisted(() => ({ values: [] as string[] }));

// The data length of every FlashList commit, in order. A keystroke burst must
// commit the held (pre-typing) list and then the settled list — never an
// intermediate query's rows.
const listCommitLengths = vi.hoisted(() => ({ values: [] as number[] }));

// A stable favorites array (its identity is part of the rows memo's deps) so
// the derivation only runs when the deferred query actually changes. The
// favorite writers are stable spies so row callback identity can be asserted.
const preferences = vi.hoisted(() => ({
  favorites: [] as string[],
  addFavorite: vi.fn<(variables: { model: string }) => void>(),
  removeFavorite: vi.fn<(variables: { model: string }) => void>(),
}));

const slotState = vi.hoisted(() => ({ bridge: undefined as unknown }));

// The device's safe-area insets. Configurable so a test can prove the list's
// viewport ends above the bottom system bar instead of under it.
const safeAreaInsets = vi.hoisted(() => ({ bottom: 0 }));

const routerBack = vi.hoisted(() => vi.fn());
// The provider-key flow the all-unavailable state opens instead of leaving the
// picker a dead end. Recorded so a test can prove the sheet closes first.
const routerPush = vi.hoisted(() => vi.fn());
// The keyboard the applied pick closes. Recorded so a test can prove the pick
// takes the search field's keyboard with it instead of leaving it up.
const keyboardDismiss = vi.hoisted(() => vi.fn());

vi.mock('@/lib/model-picker-rows', async importOriginal => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const build = actual.buildModelPickerRows as (input: {
    models: SessionModelOption[];
    search: string;
    favoriteIds: Set<string>;
  }) => ModelPickerRow[];
  return {
    ...actual,
    buildModelPickerRows: (input: Parameters<typeof build>[0]) => {
      buildSearchCalls.values.push(input.search);
      return build(input);
    },
  };
});

vi.mock('@/lib/route-registry', () => ({
  modelPickerSlot: {
    get: () => slotState.bridge,
    clear: vi.fn(),
    subscribe: () => () => undefined,
  },
  UNFENCED_ROUTE_KEY: 'unscoped',
  useRouteRegistry: vi.fn(),
}));

vi.mock('@/lib/hooks/use-model-preferences', () => ({
  useModelPreferences: () => ({
    favorites: preferences.favorites,
    favoritesError: null,
    addFavorite: preferences.addFavorite,
    removeFavorite: preferences.removeFavorite,
  }),
}));

// FlashList renders through a callback; this mock mirrors the real list (rows
// via renderItem, key via keyExtractor, item type via getItemType, the header
// above the rows) so row and header assertions see real content, and records
// each commit's data length.
vi.mock('@shopify/flash-list', async () => {
  const React = await import('react');
  return {
    FlashList: (props: {
      data: readonly ModelPickerRow[];
      renderItem?: (info: { item: ModelPickerRow; index: number }) => ReactNode;
      keyExtractor?: (item: ModelPickerRow, index: number) => string;
      getItemType?: (item: ModelPickerRow | undefined) => string | undefined;
      ListHeaderComponent?: ReactNode;
      style?: unknown;
      contentContainerStyle?: unknown;
    }) => {
      listCommitLengths.values.push(props.data.length);
      const rows = props.data.map((item, index) =>
        React.createElement(
          React.Fragment,
          { key: props.keyExtractor ? props.keyExtractor(item, index) : String(index) },
          props.renderItem ? props.renderItem({ item, index }) : null
        )
      );
      return React.createElement(
        'FlashList',
        {
          data: props.data,
          getItemType: props.getItemType,
          renderItem: props.renderItem,
          keyExtractor: props.keyExtractor,
          ListHeaderComponent: props.ListHeaderComponent,
          style: props.style,
          contentContainerStyle: props.contentContainerStyle,
        },
        props.ListHeaderComponent,
        ...rows
      );
    },
  };
});

vi.mock('react-native', () => ({
  // `withRtlInputAlignment` reads I18nManager on every render.
  I18nManager: { isRTL: false },
  Keyboard: { dismiss: keyboardDismiss },
  Pressable: 'Pressable',
  TextInput: 'TextInput',
  View: 'View',
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: routerBack, push: routerPush }),
  useLocalSearchParams: () => ({}),
  useFocusEffect: vi.fn(),
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: safeAreaInsets.bottom, left: 0, right: 0 }),
}));
vi.mock('@/components/picker-sheet', () => ({
  PickerSheet: (props: {
    children?: ReactNode;
    headerContent?: ReactNode;
    onDone?: () => void;
    onCancel?: () => void;
  }) =>
    createElement(
      'PickerSheet',
      { onDone: props.onDone, onCancel: props.onCancel },
      props.headerContent,
      props.children
    ),
}));
// EmptyState renders its `action` node (as the real component does) so the
// empty state's clear CTA is reachable from the tree; `title` and `description`
// stay props for the copy assertions.
vi.mock('@/components/empty-state', () => ({
  StateAction: 'StateAction',
  EmptyState: (props: { title: string; description?: ReactNode; action?: ReactNode }) =>
    createElement(
      'EmptyState',
      { title: props.title, description: props.description },
      props.action
    ),
}));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Info: 'Info',
  Plus: 'Plus',
  RefreshCw: 'RefreshCw',
  Search: 'Search',
  SearchX: 'SearchX',
  X: 'X',
}));
vi.mock('@/components/agents/model-selector', () => ({
  ModelPickerOptionRow: 'ModelPickerOptionRow',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#6b7280',
    foreground: '#111827',
    destructive: '#ef4444',
  }),
}));

const TOTAL_OPTIONS = 300;
const FINAL_QUERY = 'model-17';
// `model-17` is a substring of `model-17` and `model-170`..`model-179`.
const FINAL_MATCH_COUNT = 11;

function makeOption(index: number): SessionModelOption {
  return {
    id: `remote-model-${index}`,
    name: `Model ${index}`,
    displayId: `model-${index}`,
    variants: [],
    isPreferred: false,
    provider: { id: 'test', name: 'Test Provider' },
    showGatewayMetadata: false,
  };
}

function makeBridge(): ModelPickerBridge {
  return {
    options: Array.from({ length: TOTAL_OPTIONS }, (_, index) => makeOption(index)),
    currentValue: '',
    currentVariant: '',
    acceptsVariant: true,
    selectionScope: {
      sessionId: 'unscoped',
      ownerConnectionId: null,
      protocol: 'unknown',
      catalogGenerationIdentity: null,
    },
    isSelectionCurrent: () => true,
    onSelect: vi.fn<() => void>(),
  };
}

function findByType(
  root: TestRenderer.ReactTestInstance,
  type: string
): TestRenderer.ReactTestInstance[] {
  return root.findAll(node => typeof node.type === 'string' && (node.type as string) === type);
}

function listHost(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  const list = findByType(renderer.root, 'FlashList')[0];
  if (!list) {
    throw new Error('FlashList not found');
  }
  return list;
}

function listRows(renderer: TestRenderer.ReactTestRenderer): ModelPickerRow[] {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return listHost(renderer).props.data as ModelPickerRow[];
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

/** The item-type selector FlashList uses to recycle headers apart from rows. */
function getItemType(
  renderer: TestRenderer.ReactTestRenderer
): (item: ModelPickerRow | undefined) => string | undefined {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return listHost(renderer).props.getItemType as (
    item: ModelPickerRow | undefined
  ) => string | undefined;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function keyExtractor(
  renderer: TestRenderer.ReactTestRenderer
): (item: ModelPickerRow | undefined, index: number) => string {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return listHost(renderer).props.keyExtractor as (
    item: ModelPickerRow | undefined,
    index: number
  ) => string;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function renderItem(
  renderer: TestRenderer.ReactTestRenderer
): (info: { item: ModelPickerRow | undefined; index: number }) => ReactNode {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return listHost(renderer).props.renderItem as (info: {
    item: ModelPickerRow | undefined;
    index: number;
  }) => ReactNode;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function listedDisplayIds(renderer: TestRenderer.ReactTestRenderer): string[] {
  return listRows(renderer)
    .filter((row): row is Extract<ModelPickerRow, { type: 'model' }> => row.type === 'model')
    .map(row => row.model.displayId);
}

function searchInput(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestInstance {
  const input = findByType(renderer.root, 'TextInput')[0];
  if (!input) {
    throw new Error('search input not found');
  }
  return input;
}

/**
 * The in-field clear affordance, found by the label the Agents search field
 * also uses. It must exist on both platforms: `clearButtonMode` is iOS-only,
 * so Android previously rendered the query with no way to clear it.
 */
function clearSearchButtons(
  renderer: TestRenderer.ReactTestRenderer
): TestRenderer.ReactTestInstance[] {
  return renderer.root.findAll(node => node.props.accessibilityLabel === 'Clear search');
}

/** Drive the uncontrolled TextInput's handler the way a keystroke would. */
function typeSearch(renderer: TestRenderer.ReactTestRenderer, next: string): void {
  const { onChangeText } = searchInput(renderer).props as {
    onChangeText: (text: string) => void;
  };
  onChangeText(next);
}

async function mount(): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(ModelPickerContent));
    await Promise.resolve();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('model picker did not render');
  }
  return renderer;
}

describe('ModelPickerContent deferred search', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    slotState.bridge = makeBridge();
    safeAreaInsets.bottom = 0;
    routerBack.mockClear();
  });

  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('finds an auto model by the translated name its row renders', async () => {
    // The row shows the catalog's name for a Kilo auto model, so the query a
    // user types is the translated one. The picker must match it, not answer
    // "No matches" for the name it drew.
    const autoModel: SessionModelOption = {
      id: 'kilo-auto/efficient',
      name: 'Auto Efficient',
      displayId: 'kilo-auto/efficient',
      variants: [],
      isPreferred: true,
      showGatewayMetadata: true,
    };
    slotState.bridge = { ...makeBridge(), options: [autoModel] };
    await i18n.changeLanguage('it');
    const renderer = await mount();

    await act(async () => {
      typeSearch(renderer, 'Efficiente');
      await Promise.resolve();
    });

    expect(listedDisplayIds(renderer)).toEqual(['kilo-auto/efficient']);

    act(() => {
      renderer.unmount();
    });
  });

  it('holds the rows while typing and commits only the settled query', async () => {
    const renderer = await mount();

    // The catalog starts fully listed: the empty query matches every option.
    expect(listedDisplayIds(renderer)).toHaveLength(TOTAL_OPTIONS);

    const commitsBefore = listCommitLengths.values.length;
    const callsBefore = buildSearchCalls.values.length;
    const heldRowCount = listRows(renderer).length;

    // One burst: several urgent keystrokes before React runs the deferred
    // render. Yielding between them lets React commit the urgent input render
    // while the list update stays pending, which is what a fast typist does.
    await act(async () => {
      typeSearch(renderer, 'm');
      await Promise.resolve();
      typeSearch(renderer, 'mo');
      await Promise.resolve();
      typeSearch(renderer, 'mod');
      await Promise.resolve();
      typeSearch(renderer, 'model-1');
      await Promise.resolve();
      typeSearch(renderer, FINAL_QUERY);
      await Promise.resolve();
    });

    // (a) Once the deferred value flushes, the rows are the final query's.
    const displayIds = listedDisplayIds(renderer);
    expect(displayIds).toHaveLength(FINAL_MATCH_COUNT);
    expect(displayIds.every(id => id.includes(FINAL_QUERY))).toBe(true);
    const settledRowCount = listRows(renderer).length;

    // (b) The urgent keystrokes did not commit filtered rows: the first list
    // commit of the burst still held the pre-typing catalog, and the only
    // other commit is the settled query. No superseded query's rows appear.
    const burstCommits = listCommitLengths.values.slice(commitsBefore);
    expect(burstCommits[0]).toBe(heldRowCount);
    expect(burstCommits.at(-1)).toBe(settledRowCount);
    expect(
      burstCommits.filter(length => length !== heldRowCount && length !== settledRowCount)
    ).toEqual([]);

    // The list derivation never saw a superseded keystroke: the memoized rows
    // were reused while the deferred query was still empty.
    const burstCalls = buildSearchCalls.values.slice(callsBefore);
    expect(burstCalls).not.toContain('m');
    expect(burstCalls).not.toContain('mo');
    expect(burstCalls).not.toContain('mod');
    expect(burstCalls).not.toContain('model-1');
    expect(burstCalls.at(-1)).toBe(FINAL_QUERY);

    act(() => {
      renderer.unmount();
    });
  });

  it('shows the existing no-matches empty state for a non-matching query', async () => {
    const renderer = await mount();

    await act(async () => {
      typeSearch(renderer, 'no-such-model-xyz');
      await Promise.resolve();
    });

    expect(findByType(renderer.root, 'FlashList')).toHaveLength(0);
    const emptyState = findByType(renderer.root, 'EmptyState');
    expect(emptyState).toHaveLength(1);
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(emptyState[0]?.props.title).toBe('No matches');
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    act(() => {
      renderer.unmount();
    });
  });

  it('offers a Clear search action in the No matches empty state that returns the full list', async () => {
    const renderer = await mount();

    await act(async () => {
      typeSearch(renderer, 'no-such-model-xyz');
      await Promise.resolve();
    });

    // The "No matches" body offers exactly one clear CTA, carrying the same
    // copy the Agents search empty state uses, so both searches recover the
    // same way.
    const clearActions = findByType(renderer.root, 'StateAction');
    expect(clearActions).toHaveLength(1);
    const clearAction = clearActions[0];
    if (!clearAction) {
      throw new Error('clear search action not found');
    }
    const actionProps = clearAction.props as unknown as {
      label?: unknown;
      onPress?: unknown;
    };
    expect(actionProps.label).toBe('Clear search');
    const onPress = actionProps.onPress;
    if (typeof onPress !== 'function') {
      throw new TypeError('clear search action is not pressable');
    }

    await act(async () => {
      (onPress as () => void)();
      await Promise.resolve();
    });

    // The empty state is gone and the unfiltered catalog is listed again.
    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(0);
    expect(listedDisplayIds(renderer)).toHaveLength(TOTAL_OPTIONS);

    act(() => {
      renderer.unmount();
    });
  });

  it('does not offer a clear action when the catalog itself is empty', async () => {
    slotState.bridge = { ...makeBridge(), options: [] };
    const renderer = await mount();

    const emptyState = findByType(renderer.root, 'EmptyState');
    expect(emptyState).toHaveLength(1);
    // The mock renders `action` as a child (as the real EmptyState does), so
    // assert on the rendered children: no action node reaches the empty state.
    expect(emptyState[0]?.children).toHaveLength(0);
    expect(findByType(renderer.root, 'StateAction')).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('offers an in-field clear affordance that resets the query', async () => {
    const renderer = await mount();

    // Nothing typed: no clear affordance, matching the Agents search field.
    expect(clearSearchButtons(renderer)).toHaveLength(0);

    await act(async () => {
      typeSearch(renderer, FINAL_QUERY);
      await Promise.resolve();
    });

    expect(listedDisplayIds(renderer)).toHaveLength(FINAL_MATCH_COUNT);
    const [clear] = clearSearchButtons(renderer);
    if (!clear) {
      throw new Error('clear affordance not found');
    }

    await act(async () => {
      (clear.props.onPress as () => void)();
      await Promise.resolve();
    });

    // Clearing drops the query the rows derive from and hides the affordance.
    expect(listedDisplayIds(renderer)).toHaveLength(TOTAL_OPTIONS);
    expect(clearSearchButtons(renderer)).toHaveLength(0);

    act(() => {
      renderer.unmount();
    });
  });

  it('lays the clear control out as its own target frame inside the field', async () => {
    const renderer = await mount();
    // The bordered field row (the shared `SearchField`): its height comes from
    // the input's own `min-h-[44px]`, so comparing the row's class list across
    // states proves the control's reveal cannot move the field.
    const emptyFieldRows = findByType(renderer.root, 'View').filter(node =>
      String(node.props.className).includes('rounded-md')
    );
    expect(emptyFieldRows).toHaveLength(1);
    const emptyFieldClass = String(emptyFieldRows[0]?.props.className);
    expect(emptyFieldClass).not.toContain('rounded-full');

    // Nothing typed: no control. The frame an audit measures is a node's own
    // box, and `hitSlop` never grows it, so a typed query must render a control
    // whose box is the target.
    expect(clearSearchButtons(renderer)).toHaveLength(0);

    await act(async () => {
      typeSearch(renderer, FINAL_QUERY);
      await Promise.resolve();
    });

    const clears = clearSearchButtons(renderer);
    expect(clears).toHaveLength(1);
    const [clear] = clears;
    if (!clear) {
      throw new Error('clear affordance not found');
    }

    // One box width/height pair only: compiling the class is what proves the
    // real box, so a second, conflicting pair cannot hide behind the order
    // Tailwind emits its rules in. The exported box carries the whole
    // `h-[48px] w-[48px] -my-[7px] items-center justify-center` quartet, whose
    // literal values are pinned in `tap-target.test.ts`.
    expect(clear.props.className).toContain(FIELD_CLEAR_BOX_CLASS);
    // No slop at all: the box itself is the target, and a reach across the
    // row's `gap-2` toward the input would take the field's own taps.
    expect(clear.props.hitSlop).toBeUndefined();

    // The compiled box, not its class text, is what the control lays out.
    const declarations = (await compiledDimensions(clear.props.className as string)) as {
      height?: number;
      width?: number;
    }[];
    const box = Object.assign({}, ...declarations) as { height: number; width: number };
    expect(box.height).toBeGreaterThanOrEqual(ICON_TARGET_DP);
    expect(box.width).toBeGreaterThanOrEqual(ICON_TARGET_DP);

    // Placement is the field's logical trailing margin, not a physical one:
    // `-me-3` is the frame's own end inset (10.5pt at the app's 14pt rem), so
    // the box's trailing edge lands on the frame's inner edge and the whole box
    // stays inside the field, and RTL mirrors it with the row instead of
    // pushing the box onto the wrong side. `compiledDimensions` compiles only
    // `h` / `w` / `min-h` / `min-w`, so the margin is a class check.
    expect(clear.props.className).toContain('-me-3');
    expect(clear.props.className).not.toMatch(/-m[rl]-/);

    // Same field row in both states: revealing the control leaves the class
    // list — and so the height the input's `min-h-[44px]` sets — untouched.
    const typedFieldRows = findByType(renderer.root, 'View').filter(node =>
      String(node.props.className).includes('rounded-md')
    );
    expect(typedFieldRows).toHaveLength(1);
    expect(String(typedFieldRows[0]?.props.className)).toBe(emptyFieldClass);

    act(() => {
      renderer.unmount();
    });
  });

  it('gives a group header and a model row different item types', async () => {
    const renderer = await mount();

    const rows = listRows(renderer);
    const header = rows.find(row => row.type === 'header');
    const model = rows.find(row => row.type === 'model');
    if (!header || !model) {
      throw new Error('expected both a header and a model row in the catalog');
    }

    // The two rows differ in height, so recycling them under one item type
    // would measure one as the other. Pin the split.
    expect(getItemType(renderer)(header)).toBe('header');
    expect(getItemType(renderer)(model)).toBe('model');

    act(() => {
      renderer.unmount();
    });
  });

  it('tolerates FlashList asking for a row past the end of the data', async () => {
    // A discarded deferred-search render can leave FlashList with shorter rows
    // than the committed list, so it passes an undefined row (KILO-APP-3K0).
    const renderer = await mount();

    expect(getItemType(renderer)(undefined)).toBeUndefined();
    expect(keyExtractor(renderer)(undefined, 7)).toBe('7');
    expect(renderItem(renderer)({ item: undefined, index: 7 })).toBeNull();

    act(() => {
      renderer.unmount();
    });
  });

  it('ends the list viewport above the bottom system bar', async () => {
    // A device with a navigation bar: the viewport must end above it, or the
    // last row is drawn under the opaque bar (a content inset only cleared the
    // end of the list, so a row at the viewport bottom stayed covered).
    safeAreaInsets.bottom = 24;
    const renderer = await mount();

    const [list] = findByType(renderer.root, 'FlashList');
    if (!list) {
      throw new Error('FlashList not found');
    }
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    const frameStyle = (
      Array.isArray(list.props.style)
        ? Object.assign({}, ...(list.props.style as Record<string, unknown>[]))
        : list.props.style
    ) as { marginBottom?: number };
    expect(frameStyle.marginBottom).toBe(24);
    // The inset lives on the frame alone; leaving it on the content as well
    // would double the reserved space.
    expect(list.props.contentContainerStyle).toBeUndefined();
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    act(() => {
      renderer.unmount();
    });
  });
});

// A remote session whose CLI reports no models projects its current selection
// as one row carrying `unavailable: true`, so the catalog has rows but nothing
// selectable. The sheet must explain that state above the rows — the row and
// the search field keep their places — instead of drawing a dead row with no
// reason. The zero-rows branch keeps its own copy and is not this state. The
// state is not a dead end: its one action closes the sheet and opens the
// provider-key form, the only place a missing credential can be added.
describe('ModelPickerContent all models unavailable', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    safeAreaInsets.bottom = 0;
    routerBack.mockClear();
    routerPush.mockClear();
  });

  it('explains the dead row above the list when every model is unavailable', async () => {
    slotState.bridge = {
      ...makeBridge(),
      options: [{ ...makeOption(0), unavailable: true }],
    };
    const renderer = await mount();

    // The row stays: it is the session's current model, so the state explains
    // why the picker offers nothing to change it to rather than hiding it.
    expect(listedDisplayIds(renderer)).toEqual(['model-0']);

    const headers = findByType(renderer.root, 'EmptyState');
    expect(headers).toHaveLength(1);
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(headers[0]?.props.title).toBe(i18n.t('agentChat.modelPicker.allUnavailableTitle'));
    expect(headers[0]?.props.description).toBe(
      i18n.t('agentChat.modelPicker.allUnavailableDescription')
    );
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    // The state's one way out: the existing "Add key" copy, a press that
    // closes the sheet first (its blur clears the model slot, so pushing on
    // top of it would come back to an expired picker) and then opens the
    // provider-key form that can make a model pickable again.
    const actions = findByType(renderer.root, 'StateAction');
    expect(actions).toHaveLength(1);
    const action = actions[0];
    if (!action) {
      throw new Error('provider key action not found');
    }
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(action.props.label).toBe(i18n.t('profile.providerKeys.add'));
    const onPress = action.props.onPress as (() => void) | undefined;
    /* eslint-enable typescript-eslint/no-unsafe-member-access */
    if (typeof onPress !== 'function') {
      throw new TypeError('provider key action is not pressable');
    }

    act(() => {
      onPress();
    });

    expect(routerBack).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledTimes(1);
    // A personal-scope href is its bare route; `providerKeyAddHref` hands an
    // object only to the organization scope, so the pushed target is the path
    // `provider-keys-screen`'s own test asserts.
    expect(routerPush).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/provider-key-add');
    expect(routerBack.mock.invocationCallOrder[0]).toBeLessThan(
      routerPush.mock.invocationCallOrder[0] ?? 0
    );

    act(() => {
      renderer.unmount();
    });
  });

  it('leaves the header off when any model can be picked', async () => {
    slotState.bridge = {
      ...makeBridge(),
      options: [{ ...makeOption(0), unavailable: true }, makeOption(1)],
    };
    const renderer = await mount();

    expect(findByType(renderer.root, 'EmptyState')).toHaveLength(0);
    expect(listedDisplayIds(renderer)).toEqual(['model-0', 'model-1']);

    act(() => {
      renderer.unmount();
    });
  });

  // An empty catalog has no query to clear and no row to pick, so the branch
  // is not a dead end when the caller can refetch: its one action is Retry,
  // wired to the bridge's refetch instead of the sheet's close.
  it('offers Retry in the zero-row state and calls the bridge refetch', async () => {
    const retryCatalog = vi.fn();
    slotState.bridge = { ...makeBridge(), options: [], retryCatalog };
    const renderer = await mount();

    const emptyState = findByType(renderer.root, 'EmptyState');
    expect(emptyState).toHaveLength(1);
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(emptyState[0]?.props.title).toBe(i18n.t('common.noModelsAvailable'));
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    const actions = findByType(renderer.root, 'StateAction');
    expect(actions).toHaveLength(1);
    const action = actions[0];
    if (!action) {
      throw new Error('retry action not found');
    }
    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(action.props.label).toBe(i18n.t('common.retry'));
    expect(action.props.icon).toBe('RefreshCw');
    const onPress = action.props.onPress as (() => void) | undefined;
    /* eslint-enable typescript-eslint/no-unsafe-member-access */
    if (typeof onPress !== 'function') {
      throw new TypeError('retry action is not pressable');
    }

    await act(async () => {
      onPress();
      await Promise.resolve();
    });

    expect(retryCatalog).toHaveBeenCalledTimes(1);
    // The open sheet kept the pick it opened on, so the refetch cannot fill it:
    // Retry closes back to the chip that shows the arriving catalog.
    expect(routerBack).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });
});

// A row press taken from filtered results must apply in one press, with the
// search field's keyboard closed as part of the pick — the same outcome as a
// pick taken with the keyboard already dismissed.
/**
 * The press the real row's Pressable performs, and the option it belongs to.
 * One named narrow of react-test-renderer's index-signature props.
 */
function rowProps(node: TestRenderer.ReactTestInstance): {
  option: SessionModelOption;
  onSelectModel: (option: SessionModelOption) => void;
} {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return {
    option: node.props.option as SessionModelOption,
    onSelectModel: node.props.onSelectModel as (option: SessionModelOption) => void,
  };
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

describe('ModelPickerContent pick while searching', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    slotState.bridge = { ...makeBridge(), currentValue: 'remote-model-0' };
    safeAreaInsets.bottom = 0;
    routerBack.mockClear();
    keyboardDismiss.mockClear();
  });

  it('applies the row it was pressed on and closes the keyboard with it', async () => {
    const renderer = await mount();

    await act(async () => {
      typeSearch(renderer, FINAL_QUERY);
      await Promise.resolve();
    });
    expect(listedDisplayIds(renderer)).toHaveLength(FINAL_MATCH_COUNT);

    const target = findByType(renderer.root, 'ModelPickerOptionRow').find(
      node => rowProps(node).option.displayId === 'model-170'
    );
    if (!target) {
      throw new Error('the searched row was not rendered');
    }

    await act(async () => {
      rowProps(target).onSelectModel(rowProps(target).option);
      await Promise.resolve();
    });

    // One press applies the choice: a single-variant model closes the sheet,
    // and the keyboard that was up for the search goes with the pick.
    expect(routerBack).toHaveBeenCalledTimes(1);
    expect(keyboardDismiss).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });
});

// A caller that stores only a model id cannot keep a thinking effort, so the
// rows must not offer one: a chip press commits and closes the sheet, and the
// caller would drop the choice without saying so. Such a caller's model tap is
// the whole selection and closes the sheet, like a single-variant model's.
describe('ModelPickerContent thinking effort availability', () => {
  const effortOption: SessionModelOption = {
    ...makeOption(0),
    id: 'effort-model',
    displayId: 'model-effort',
    variants: ['low', 'high'],
  };

  // Done is the one close that commits a pick; this harness mocks the focus
  // effect out (see `expo-router`), so the commit is whatever the close does.
  function mountWith(acceptsVariant: boolean) {
    slotState.bridge = {
      ...makeBridge(),
      options: [effortOption],
      currentValue: effortOption.id,
      currentVariant: 'low',
      acceptsVariant,
    };
  }

  function modelRow(renderer: TestRenderer.ReactTestRenderer) {
    const row = findByType(renderer.root, 'ModelPickerOptionRow').find(
      node => rowProps(node).option.id === effortOption.id
    );
    if (!row) {
      throw new Error('the effort model row was not rendered');
    }
    return row;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    routerBack.mockClear();
    keyboardDismiss.mockClear();
  });

  it('hands the row the caller availability the bridge carries', async () => {
    mountWith(false);
    const renderer = await mount();

    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    expect(modelRow(renderer).props.acceptsVariant).toBe(false);
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    act(() => {
      renderer.unmount();
    });
  });

  it('closes on the model tap when the caller keeps no variant', async () => {
    mountWith(false);
    const renderer = await mount();
    const row = modelRow(renderer);

    await act(async () => {
      rowProps(row).onSelectModel(effortOption);
      await Promise.resolve();
    });

    // The tap is the whole selection: no effort chooser follows it, and the
    // sheet closes exactly as it does for a single-variant model.
    expect(routerBack).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the sheet open for the effort choice when the caller keeps variants', async () => {
    mountWith(true);
    const renderer = await mount();
    const row = modelRow(renderer);

    await act(async () => {
      rowProps(row).onSelectModel(effortOption);
      await Promise.resolve();
    });

    expect(routerBack).not.toHaveBeenCalled();
    expect(keyboardDismiss).toHaveBeenCalledTimes(1);

    act(() => {
      renderer.unmount();
    });
  });

  // The sheet stays open after a tap on a model with several efforts, so that
  // pick is pending until the sheet closes. Done is the one close that commits
  // it, and this block runs the route's focus effect for real so the exits can
  // be told apart.
  describe('closing with a pending pick', () => {
    const otherOption: SessionModelOption = { ...makeOption(1), id: 'other-model' };

    beforeEach(() => {
      vi.mocked(useFocusEffect).mockImplementation(effect => {
        // eslint-disable-next-line react-hooks/exhaustive-deps -- the mock runs the route's own memoized effect
        useEffect(effect, [effect]);
      });
      slotState.bridge = {
        ...makeBridge(),
        options: [otherOption, effortOption],
        currentValue: otherOption.id,
        currentVariant: '',
        acceptsVariant: true,
      };
    });

    afterEach(() => {
      vi.mocked(useFocusEffect).mockReset();
    });

    /** `null` leaves the way the sheet's own dismissals do: Android Back or an iOS swipe pops the route. */
    async function pickEffortModelThen(header: 'onDone' | 'onCancel' | null) {
      const bridge = slotState.bridge as ModelPickerBridge;
      const renderer = await mount();
      await act(async () => {
        rowProps(modelRow(renderer)).onSelectModel(effortOption);
        await Promise.resolve();
      });
      const sheet = findByType(renderer.root, 'PickerSheet')[0];
      if (!sheet) {
        throw new Error('the picker sheet was not rendered');
      }
      if (header !== null) {
        act(() => {
          (sheet.props[header] as () => void)();
        });
      }
      act(() => {
        renderer.unmount();
      });
      return bridge.onSelect;
    }

    it('keeps the pending pick when Done closes the sheet', async () => {
      const onSelect = await pickEffortModelThen('onDone');

      expect(routerBack).toHaveBeenCalledTimes(1);
      expect(onSelect).toHaveBeenCalledTimes(1);
    });

    it('drops the pending pick when Cancel closes the sheet', async () => {
      const onSelect = await pickEffortModelThen('onCancel');

      expect(routerBack).toHaveBeenCalledTimes(1);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('drops the pending pick when Back or a swipe closes the sheet', async () => {
      const onSelect = await pickEffortModelThen(null);

      expect(onSelect).not.toHaveBeenCalled();
    });
  });
});
describe('ModelPickerContent selected row', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    slotState.bridge = { ...makeBridge(), currentValue: 'remote-model-17' };
  });

  it('marks exactly the bridge current model as the selected row', async () => {
    const renderer = await mount();

    /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
    const selectedIds = findByType(renderer.root, 'ModelPickerOptionRow')
      .filter(node => node.props.selected === true)
      .map(node => (node.props.option as SessionModelOption).id);
    /* eslint-enable typescript-eslint/no-unsafe-member-access */

    expect(selectedIds).toEqual(['remote-model-17']);

    act(() => {
      renderer.unmount();
    });
  });
});

function modelRowProps(node: TestRenderer.ReactTestInstance): {
  option: SessionModelOption;
  selected: boolean;
  selectedVariant: string;
  acceptsVariant: boolean;
  isFavorite: boolean;
  showProvider: boolean;
  onSelectModel: (option: SessionModelOption) => void;
  onSelectVariant: (variant: string) => void;
  onToggleFavorite: (option: SessionModelOption) => void;
} {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- react-test-renderer props are an index signature */
  return {
    option: node.props.option as SessionModelOption,
    selected: node.props.selected as boolean,
    selectedVariant: node.props.selectedVariant as string,
    acceptsVariant: node.props.acceptsVariant as boolean,
    isFavorite: node.props.isFavorite as boolean,
    showProvider: node.props.showProvider as boolean,
    onSelectModel: node.props.onSelectModel as (option: SessionModelOption) => void,
    onSelectVariant: node.props.onSelectVariant as (variant: string) => void,
    onToggleFavorite: node.props.onToggleFavorite as (option: SessionModelOption) => void,
  };
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function rowsById(
  renderer: TestRenderer.ReactTestRenderer
): Map<string, ReturnType<typeof modelRowProps>> {
  return new Map(
    findByType(renderer.root, 'ModelPickerOptionRow').map(node => {
      const props = modelRowProps(node);
      return [props.option.id, props];
    })
  );
}

// Interactive selection, effort and favorite changes must not invalidate every
// mounted row: the row is memoized, its callbacks keep stable identities, and
// only the selected row receives the active effort. These assertions pin the
// prop identity contract that lets React skip unchanged rows, rather than
// measuring wall-clock render time.
describe('ModelPickerContent row prop stability', () => {
  const optionA: SessionModelOption = {
    ...makeOption(0),
    id: 'model-a',
    displayId: 'model-a',
    variants: ['low', 'high'],
  };
  const optionB: SessionModelOption = {
    ...makeOption(1),
    id: 'model-b',
    displayId: 'model-b',
    variants: ['low'],
  };
  const optionC: SessionModelOption = {
    ...makeOption(2),
    id: 'model-c',
    displayId: 'model-c',
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buildSearchCalls.values.length = 0;
    listCommitLengths.values.length = 0;
    slotState.bridge = {
      ...makeBridge(),
      options: [optionA, optionB, optionC],
      currentValue: optionA.id,
      currentVariant: 'high',
    };
    preferences.favorites = [];
    preferences.addFavorite.mockReset();
    preferences.removeFavorite.mockReset();
    routerBack.mockClear();
  });

  it('keeps row callbacks stable and scopes selectedVariant to the selected row', async () => {
    const renderer = await mount();
    const before = rowsById(renderer);
    expect(before.get(optionA.id)?.selectedVariant).toBe('high');
    expect(before.get(optionB.id)?.selectedVariant).toBe('');
    expect(before.get(optionC.id)?.selectedVariant).toBe('');

    const beforeB = before.get(optionB.id);
    if (!beforeB) {
      throw new Error('option B row was not rendered');
    }

    await act(async () => {
      beforeB.onSelectModel(optionB);
      await Promise.resolve();
    });

    const after = rowsById(renderer);
    for (const id of [optionA.id, optionB.id, optionC.id]) {
      const previous = before.get(id);
      const next = after.get(id);
      expect(next?.onSelectModel).toBe(previous?.onSelectModel);
      expect(next?.onSelectVariant).toBe(previous?.onSelectVariant);
      expect(next?.onToggleFavorite).toBe(previous?.onToggleFavorite);
    }

    const afterA = after.get(optionA.id);
    const afterB = after.get(optionB.id);
    const afterC = after.get(optionC.id);
    expect(afterA?.selected).toBe(false);
    expect(afterA?.selectedVariant).toBe('');
    expect(afterB?.selected).toBe(true);
    expect(afterB?.selectedVariant).toBe('low');
    expect(afterC?.selectedVariant).toBe('');

    // The untouched row keeps every prop identity, not just its values, so the
    // memoized row can bail out of rendering.
    const beforeC = before.get(optionC.id);
    expect(afterC?.option).toBe(beforeC?.option);
    expect(afterC?.selected).toBe(beforeC?.selected);
    expect(afterC?.selectedVariant).toBe(beforeC?.selectedVariant);
    expect(afterC?.acceptsVariant).toBe(beforeC?.acceptsVariant);
    expect(afterC?.isFavorite).toBe(beforeC?.isFavorite);
    expect(afterC?.showProvider).toBe(beforeC?.showProvider);
    expect(afterC?.onSelectModel).toBe(beforeC?.onSelectModel);
    expect(afterC?.onSelectVariant).toBe(beforeC?.onSelectVariant);
    expect(afterC?.onToggleFavorite).toBe(beforeC?.onToggleFavorite);

    act(() => {
      renderer.unmount();
    });
  });

  it('keeps the favorite callback stable and reads the latest favorites', async () => {
    preferences.addFavorite.mockImplementation(({ model }) => {
      preferences.favorites = [model];
    });
    preferences.removeFavorite.mockImplementation(({ model }) => {
      preferences.favorites = preferences.favorites.filter(id => id !== model);
    });

    const renderer = await mount();
    const before = rowsById(renderer);
    const beforeB = before.get(optionB.id);
    const beforeC = before.get(optionC.id);
    if (!beforeB || !beforeC) {
      throw new Error('expected option rows were not rendered');
    }

    await act(async () => {
      beforeC.onToggleFavorite(optionC);
      await Promise.resolve();
    });
    expect(preferences.addFavorite).toHaveBeenCalledWith({ model: optionC.id });

    // A later state update publishes the new favorites to the row through the
    // same toggle callback identity.
    await act(async () => {
      beforeB.onSelectModel(optionB);
      await Promise.resolve();
    });
    const after = rowsById(renderer);
    const afterC = after.get(optionC.id);
    expect(afterC?.onToggleFavorite).toBe(beforeC.onToggleFavorite);
    expect(afterC?.isFavorite).toBe(true);

    await act(async () => {
      beforeC.onToggleFavorite(optionC);
      await Promise.resolve();
    });
    expect(preferences.removeFavorite).toHaveBeenCalledWith({ model: optionC.id });

    act(() => {
      renderer.unmount();
    });
  });
});
