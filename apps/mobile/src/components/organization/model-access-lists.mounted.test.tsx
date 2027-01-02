/* eslint-disable max-lines -- both provider filter states and the model list share the mounted list harness */
import { createElement, Fragment } from 'react';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { i18n } from '@/i18n';
import { TAB_SCREEN_TRAILING_GAP } from '@/components/tab-screen';
import { type ModelRow, modelRowNote } from '@/lib/organization/model-access';
import {
  type ProviderMetadataState,
  type ProviderPolicySummary,
} from '@/lib/organization/provider-filters';

import { ModelAllowList, ProviderAllowList } from './model-access-lists';

// FlashList renders through callbacks, so a host-string mock would drop both the
// rows and the empty state. This mock mirrors the real list: the header always,
// the rows through `renderItem`, and the empty component only when data is empty.
// The two style props are forwarded so a test reads the frame and content
// reservations the component sets.
vi.mock('@shopify/flash-list', async () => {
  // `vi.mock` factories hoist above this file's imports, so `react` is loaded
  // from inside the factory; a static import would not be defined yet.
  const React = await import('react');
  return {
    FlashList: (props: {
      data: readonly unknown[];
      renderItem?: (info: { item: unknown; index: number }) => React.ReactNode;
      ListHeaderComponent?: React.ReactNode;
      ListEmptyComponent?: React.ReactNode;
      style?: unknown;
      contentContainerStyle?: unknown;
    }) =>
      React.createElement(
        'FlashList',
        { style: props.style, contentContainerStyle: props.contentContainerStyle },
        props.ListHeaderComponent,
        ...props.data.map((item, index) => props.renderItem?.({ item, index })),
        props.data.length === 0 ? props.ListEmptyComponent : null
      ),
  };
});
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  useColorScheme: () => 'light',
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}));
// The lists draw the tab-screen frame, so its own logic runs: only the pieces
// it reads from outside are fixed, the tab bar's height and the keyboard.
const frame = vi.hoisted(() => ({ tabBarHeight: 56, keyboardHeight: 300 }));
const keyboardMotion = vi.hoisted(() => ({
  height: { value: 0 },
  progress: { value: 0 },
}));
const reanimated = vi.hoisted(() => ({
  styleFactories: [] as (() => Record<string, unknown>)[],
}));
vi.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: 'View' },
  useAnimatedStyle: (factory: () => Record<string, unknown>) => {
    reanimated.styleFactories.push(factory);
    return factory();
  },
}));
vi.mock('@/components/keyboard-motion-provider', () => ({
  useKeyboardMotionHeight: () => keyboardMotion.height,
  useKeyboardMotionProgress: () => keyboardMotion.progress,
  useKeyboardMotionTransition: () => undefined,
}));
// The tabs layout publishes the rendered bar height; this suite fixes it so the
// frame's reserve is a number a test can name.
vi.mock('@/lib/tab-bar-clearance', () => ({
  useEffectiveTabBarHeight: () => frame.tabBarHeight,
}));
vi.mock('@/lib/screen-insets', () => ({ useSideInsetMarginStyle: () => undefined }));
// The search field is driven through its own `onChangeText`, the query the
// component keeps in state; the field's own layout has its own suite.
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/icons', () => ({
  SearchX: 'SearchX',
  RotateCcw: 'RotateCcw',
  SlidersHorizontal: 'SlidersHorizontal',
  X: 'X',
  Globe: 'Globe',
}));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/organization/provider-details-sheet', () => ({
  ProviderDetailsSheet: 'ProviderDetailsSheet',
}));
vi.mock('@/components/ui/row-group', () => ({
  RowGroup: 'RowGroup',
  RowGroupItem: 'RowGroupItem',
  rowGroupPosition: () => 'only',
}));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible?: boolean; children?: React.ReactNode }) =>
      props.visible ? React.createElement('Sheet', props, props.children) : null,
  };
});
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/lib/haptics', () => ({ selectionHaptic: vi.fn() }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    primary: '#000000',
    primaryForeground: '#ffffff',
    mutedForeground: '#666666',
    secondaryForeground: '#000000',
    foreground: '#000000',
  }),
}));
// The no-match state nests a surface so it can drop the reserve the screen's
// surface carries; the host string keeps that prop readable in the tree.
vi.mock('@/components/centered-state-surface', () => ({ StateSurface: 'StateSurface' }));

const DRAFT = { providerAllowList: [], modelAllowList: [] };

const onChange = vi.fn<() => void>();
const LIST_PROPS = { draft: DRAFT, onChange, disabled: false };

let renderer: ReactTestRenderer | undefined = undefined;

function readyMetadata(
  summaries: Readonly<Record<string, ProviderPolicySummary>>
): ProviderMetadataState {
  return { status: 'ready', bySlug: new Map(Object.entries(summaries)) };
}

async function mount(
  providers: readonly string[],
  names: Readonly<Record<string, string>> = {},
  props: Readonly<{
    metadata?: ProviderMetadataState;
    onRetryMetadata?: () => void;
    metadataIsFetching?: boolean;
    initialFilters?: { noTraining: 'all' | 'yes' | 'no'; zdr: 'all' | 'yes' | 'no' };
    initialHeadquarters?: readonly string[];
    initialFilterSheetVisible?: boolean;
  }> = {}
) {
  const view = await renderWithProviders(
    createElement(ProviderAllowList, { ...LIST_PROPS, providers, names, ...props })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

const MODELS = [{ id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' }];

/** The model list alone, over the rows a case names. */
async function mountModelList(models: readonly ModelRow[]) {
  const view = await renderWithProviders(createElement(ModelAllowList, { ...LIST_PROPS, models }));
  renderer = view.renderer;
  return view.renderer.root;
}

/** Both lists of the Providers and models tab, as the form renders them. */
async function mountBothLists() {
  const view = await renderWithProviders(
    createElement(
      Fragment,
      null,
      createElement(ProviderAllowList, { ...LIST_PROPS, providers: ['anthropic'], names: {} }),
      createElement(ModelAllowList, { ...LIST_PROPS, models: MODELS })
    )
  );
  renderer = view.renderer;
  return view.renderer.root;
}

/**
 * Each list's frame wrapper: the `View` host node the list renders inside, in
 * the order the two lists render. The mocked FlashList component sits between
 * the list node and that host node, so the walk skips it.
 */
function listFrames(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'FlashList'))
    .map(list => {
      for (let node = list.parent; node; node = node.parent) {
        if (Object.is(node.type, 'View')) {
          return node;
        }
      }
      throw new Error('the list renders outside its frame');
    });
}

/** The margin each list's frame reserves at the window's bottom edge. */
function frameMargins(root: ReactTestRenderer['root']) {
  return listFrames(root).map(node => {
    const style: unknown = node.props.style;
    if (typeof style !== 'object' || style === null || !('marginBottom' in style)) {
      return undefined;
    }
    const { marginBottom } = style;
    return typeof marginBottom === 'number' ? marginBottom : undefined;
  });
}

/** The content-container style each list sets on its rows. */
function listContentStyles(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'FlashList'))
    .map(node => node.props.contentContainerStyle);
}

function typeQuery(root: ReactTestRenderer['root'], text: string) {
  const field = root.findByType('SearchField' as never);
  act(() => {
    (field.props.onChangeText as (next: string) => void)(text);
  });
}

/** The rendered empty-state title, or `undefined` when the rows show instead. */
function emptyLabel(root: ReactTestRenderer['root']): unknown {
  const [state] = root.findAll(node => Object.is(node.type, 'EmptyState'));
  return state?.props.title;
}

/** Each rendered model row's title and subtitle, in order. */
function rows(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'PreferenceRow'))
    .map(node => ({
      title: node.props.title as unknown,
      subtitle: node.props.subtitle as unknown,
    }));
}

/** Each rendered provider row's visible text lines and switch value. */
function providerRows(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'RowFrame'))
    .map(node => {
      const texts = node
        .findAll(child => Object.is(child.type, 'Text'))
        .map(child => child.props.children as unknown);
      const trailing = node.props.trailing as { value?: boolean } | undefined;
      return {
        title: texts[0],
        texts,
        value: trailing?.value,
        trailing: node.props.trailing as { accessibilityLabel?: string } | undefined,
      };
    });
}

function providerTitles(root: ReactTestRenderer['root']) {
  return providerRows(root).map(row => row.title);
}

function byTestID(root: ReactTestRenderer['root'], testID: string) {
  const match = root.findAll(node => node.props.testID === testID)[0];
  if (match === undefined) {
    throw new Error(`missing node with testID ${testID}`);
  }
  return match;
}

function press(root: ReactTestRenderer['root'], testID: string) {
  act(() => {
    (byTestID(root, testID).props.onPress as () => void)();
  });
}

const FIXTURE_SUMMARIES = {
  anthropic: {
    noTraining: true,
    zdr: true,
    safetyRetention: false,
    headquarters: 'US',
    byokOnly: false,
  },
  openrouter: {
    noTraining: true,
    zdr: false,
    safetyRetention: false,
    headquarters: 'DE',
    byokOnly: false,
  },
  'byok-provider': {
    noTraining: false,
    zdr: false,
    safetyRetention: false,
    headquarters: 'CH',
    byokOnly: true,
  },
} as const satisfies Record<string, ProviderPolicySummary>;

beforeEach(() => {
  onChange.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  // The keyboard shared values outlive one mount; every case starts with down.
  keyboardMotion.height.value = 0;
  keyboardMotion.progress.value = 0;
  reanimated.styleFactories.length = 0;
});

describe('ProviderAllowList empty state', () => {
  it('shows the intro line and the no-providers state, with nothing to search or act on', async () => {
    const root = await mount([]);
    const copy = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);

    expect(emptyLabel(root)).toBe('No providers are available for this organization.');
    // The intro line stays: it says what the tab's list would be.
    expect(copy).toContain(i18n.t('organizationModelAccess.providersDescription'));
    expect(root.findAll(node => Object.is(node.type, 'SearchField'))).toHaveLength(0);
    expect(copy).not.toContain(i18n.t('organizationModelAccess.allowAllShown'));
    expect(copy).not.toContain(i18n.t('organizationModelAccess.denyAllShown'));
  });

  it('keeps every row for a query of only whitespace', async () => {
    const root = await mount(['anthropic', 'openai']);

    typeQuery(root, '   ');

    expect(emptyLabel(root)).toBeUndefined();
    expect(providerRows(root)).toHaveLength(2);
  });

  it('says the search matched nothing while keeping the search field and both bulk actions', async () => {
    const root = await mount(['anthropic']);

    typeQuery(root, 'zzz');

    expect(emptyLabel(root)).toBe('No providers match this search.');
    expect(root.findAll(node => Object.is(node.type, 'SearchField'))).toHaveLength(1);
    // The no-match state keeps its way out: clearing the query brings the rows
    // back, and the bulk actions still apply to whatever the query keeps.
    const copy = root
      .findAll(node => Object.is(node.type, 'Text'))
      .map(node => node.props.children);
    expect(copy).toContain(i18n.t('organizationModelAccess.allowAllShown'));
    expect(copy).toContain(i18n.t('organizationModelAccess.denyAllShown'));
  });

  it('brings the rows back when the query is cleared', async () => {
    const root = await mount(['anthropic', 'openai']);
    expect(emptyLabel(root)).toBeUndefined();

    typeQuery(root, 'zzz');
    expect(emptyLabel(root)).toBe('No providers match this search.');

    typeQuery(root, '');
    expect(emptyLabel(root)).toBeUndefined();
    expect(providerRows(root)).toHaveLength(2);
  });

  it('renders the provider rows, not an empty state, when providers are available', async () => {
    const root = await mount(['anthropic']);

    expect(emptyLabel(root)).toBeUndefined();
    expect(providerTitles(root)).toEqual(['anthropic']);
  });
});

describe('ProviderAllowList rows', () => {
  it('titles a named row with its display name and draws no second line', async () => {
    const root = await mount(['anthropic', 'openrouter'], { openrouter: 'OpenRouter Gateway' });

    expect(providerTitles(root)).toEqual(['anthropic', 'OpenRouter Gateway']);
  });

  it('keeps the slug as the title when the answer carries an empty name', async () => {
    const root = await mount(['anthropic'], { anthropic: '' });

    // A blank title reads as a broken row, so an empty name is treated like a
    // missing one.
    expect(providerTitles(root)).toEqual(['anthropic']);
  });

  it('finds a row by its display name', async () => {
    const root = await mount(['anthropic', 'openrouter'], { openrouter: 'Aggregator' });

    typeQuery(root, 'aggreg');

    expect(providerTitles(root)).toEqual(['Aggregator']);
  });

  it('still finds a row by its slug', async () => {
    const root = await mount(['anthropic', 'openrouter'], { openrouter: 'Aggregator' });

    typeQuery(root, 'router');

    expect(providerTitles(root)).toEqual(['Aggregator']);
  });

  it('opens provider details from the row content while the switch toggles the provider', async () => {
    await mount(['anthropic']);
    const currentRoot = () => {
      if (!renderer) {
        throw new Error('renderer is not mounted');
      }
      return renderer.root;
    };
    const row = currentRoot().findByType('RowFrame' as never);
    const sheet = () => currentRoot().findByType('ProviderDetailsSheet' as never);

    expect(row.props.pressTarget).toBe('content');
    expect(row.props.contentAccessibilityLabel).toBe(
      i18n.t('organizationModelAccess.providerDetailsA11y', { provider: 'anthropic' })
    );
    expect(sheet().props.visible).toBe(false);

    act(() => {
      (row.props.onPress as () => void)();
    });
    expect(sheet().props).toMatchObject({
      visible: true,
      providerSlug: 'anthropic',
      providerName: 'anthropic',
    });

    const trailing = row.props.trailing as {
      value: boolean;
      onValueChange: (next: boolean) => void;
    };
    expect(trailing.value).toBe(false);
    act(() => {
      trailing.onValueChange(true);
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...DRAFT,
      providerAllowList: ['anthropic'],
    });
    expect(sheet().props.visible).toBe(true);
  });
});

function buttonWithText(root: ReactTestRenderer['root'], label: string) {
  const button = root
    .findAll(node => Object.is(node.type, 'Button'))
    .find(
      node =>
        node.findAll(child => Object.is(child.type, 'Text') && child.props.children === label)
          .length > 0
    );
  if (button === undefined) {
    throw new Error(`missing button ${label}`);
  }
  return button;
}

function visibleTexts(root: ReactTestRenderer['root']) {
  return root
    .findAll(node => Object.is(node.type, 'Text'))
    .map(node => node.props.children as unknown);
}

describe('ProviderAllowList provider metadata', () => {
  const PROVIDERS = ['anthropic', 'openrouter', 'byok-provider'] as const;
  const NAMES = {
    anthropic: 'Anthropic',
    openrouter: 'OpenRouter Gateway',
    'byok-provider': 'BYOK Provider',
  };

  it('renders policy badges, avoids redundant No training labels, and shows headquarters', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
    });

    expect(providerRows(root).map(row => row.texts)).toEqual([
      ['Anthropic', i18n.t('organizationModelAccess.providerFilterZdr'), 'United States'],
      ['OpenRouter Gateway', i18n.t('organizationModelAccess.providerFilterNoTraining'), 'Germany'],
      ['BYOK Provider', i18n.t('organizationModelAccess.providerBadgeByokRequired'), 'Switzerland'],
    ]);
    const [anthropic] = providerRows(root);
    expect(anthropic?.trailing?.accessibilityLabel).toContain(
      i18n.t('organizationModelAccess.providerFilterZdr')
    );
    expect(anthropic?.trailing?.accessibilityLabel).toContain('United States');
  });

  it('filters by policy and location, shows removable chips, and filters bulk actions', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
    });

    press(root, 'provider-open-filters');
    expect(root.findAll(node => Object.is(node.type, 'Sheet'))).toHaveLength(1);
    press(root, 'provider-filter-no-training-yes');
    press(root, 'provider-filter-location-US');
    act(() => {
      (root.findByType('SheetHeader' as never).props.onDone as () => void)();
    });

    expect(providerTitles(root)).toEqual(['Anthropic']);
    expect(visibleTexts(root)).toContain('No training: Reported');
    expect(visibleTexts(root)).toContain('Location: United States');

    const allowButton = buttonWithText(root, i18n.t('organizationModelAccess.allowAllShown'));
    const denyButton = buttonWithText(root, i18n.t('organizationModelAccess.denyAllShown'));
    expect(allowButton.parent).toBe(denyButton.parent);
    const clearButton = byTestID(root, 'provider-clear-filters');
    expect(clearButton.parent?.props.accessibilityLabel).toBe(
      i18n.t('usage.filters.activeFilters')
    );

    act(() => {
      (allowButton.props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({
      ...DRAFT,
      providerAllowList: ['anthropic'],
    });
  });

  it('multi-selects locations, removes chips, and clears every active filter', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilters: { noTraining: 'yes', zdr: 'all' },
      initialHeadquarters: ['US', 'DE'],
    });

    expect(providerTitles(root)).toEqual(['Anthropic', 'OpenRouter Gateway']);
    expect(visibleTexts(root)).toContain('No training: Reported');
    expect(visibleTexts(root)).toContain('Location: United States');
    expect(visibleTexts(root)).toContain('Location: Germany');

    press(root, 'provider-active-filter-location-US');
    expect(providerTitles(root)).toEqual(['OpenRouter Gateway']);
    expect(visibleTexts(root)).not.toContain('Location: United States');

    press(root, 'provider-clear-filters');
    expect(providerTitles(root)).toEqual(['Anthropic', 'OpenRouter Gateway', 'BYOK Provider']);
    expect(visibleTexts(root)).not.toContain('No training: Reported');
    expect(visibleTexts(root)).not.toContain('Location: Germany');
  });

  it('keeps the search-empty state when a search leaves nothing while filters are active', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilters: { noTraining: 'all', zdr: 'yes' },
    });

    typeQuery(root, 'zzz');

    expect(emptyLabel(root)).toBe('No providers match this search.');
    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.action).toBeUndefined();
  });

  it('includes each selected policy value in its removable filter chip accessible name', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilters: { noTraining: 'yes', zdr: 'no' },
    });

    expect(byTestID(root, 'provider-active-filter-no-training').props.accessibilityLabel).toBe(
      i18n.t('organizationModelAccess.providerFilterRemove', {
        filter: i18n.t('organizationModelAccess.providerFilterChipNoTraining', {
          value: i18n.t('organizationModelAccess.providerFilterReported'),
        }),
      })
    );
    expect(byTestID(root, 'provider-active-filter-zdr').props.accessibilityLabel).toBe(
      i18n.t('organizationModelAccess.providerFilterRemove', {
        filter: i18n.t('organizationModelAccess.providerFilterChipZdr', {
          value: i18n.t('organizationModelAccess.providerFilterNotGuaranteed'),
        }),
      })
    );
  });

  it('distinguishes a filter-driven no-match state with a Clear filters action', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilters: { noTraining: 'all', zdr: 'yes' },
      initialHeadquarters: ['JP'],
    });

    expect(emptyLabel(root)).toBe('No providers match these filters.');
    expect(visibleTexts(root)).not.toContain(i18n.t('organizationModelAccess.providersEmpty'));
    // The empty state's primary CTA is the only Clear filters action while it shows.
    expect(root.findAll(node => node.props.testID === 'provider-clear-filters')).toHaveLength(0);
    const empty = root.findByType('EmptyState' as never);
    const action = empty.props.action as {
      props: { label: string; onPress: () => void };
    };
    expect(action.props.label).toBe(i18n.t('common.clearFilters'));
    act(() => {
      action.props.onPress();
    });
    expect(emptyLabel(root)).toBeUndefined();
    expect(providerRows(root)).toHaveLength(3);
  });

  it('shows a non-blocking error banner and retries provider metadata', async () => {
    const retry = vi.fn<() => void>();
    const root = await mount(['anthropic'], NAMES, {
      metadata: { status: 'error' },
      onRetryMetadata: retry,
      metadataIsFetching: true,
    });

    expect(providerTitles(root)).toEqual(['Anthropic']);
    expect(visibleTexts(root)).toContain(i18n.t('organizationModelAccess.providerMetadataError'));
    const retryButton = buttonWithText(root, i18n.t('common.retry'));
    expect(retryButton.props.loading).toBe(true);
    act(() => {
      (retryButton.props.onPress as () => void)();
    });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('shows loading skeletons inside the filter sheet while metadata loads', async () => {
    const root = await mount(['anthropic'], NAMES, {
      metadata: { status: 'loading' },
      initialFilterSheetVisible: true,
    });

    expect(root.findAll(node => Object.is(node.type, 'RowSkeleton'))).toHaveLength(2);
    expect(root.findAll(node => Object.is(node.type, 'ChoiceRow'))).toHaveLength(0);
  });

  it('shows a retryable error inside the filter sheet when metadata fails', async () => {
    const retry = vi.fn<() => void>();
    const root = await mount(['anthropic'], NAMES, {
      metadata: { status: 'error' },
      onRetryMetadata: retry,
      initialFilterSheetVisible: true,
    });

    const error = root.findByType('QueryError' as never);
    expect(error.props.title).toBe(i18n.t('organizationModelAccess.providerMetadataError'));
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(retry).toHaveBeenCalledOnce();
  });

  it('shows the empty location state inside the filter sheet when no headquarters exist', async () => {
    const root = await mount(['anthropic'], NAMES, {
      metadata: readyMetadata({}),
      initialFilterSheetVisible: true,
    });

    const empty = root.findByType('EmptyState' as never);
    expect(empty.props.title).toBe(i18n.t('organizationModelAccess.providerFilterLocationEmpty'));
  });

  it('labels each policy chip group with its policy name', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilterSheetVisible: true,
    });

    expect(byTestID(root, 'provider-filter-no-training-all').props.accessibilityLabel).toBe(
      i18n.t('organizationModelAccess.providerFilterChipNoTraining', {
        value: i18n.t('common.all'),
      })
    );
    expect(byTestID(root, 'provider-filter-zdr-no').props.accessibilityLabel).toBe(
      i18n.t('organizationModelAccess.providerFilterChipZdr', {
        value: i18n.t('organizationModelAccess.providerFilterNotGuaranteed'),
      })
    );
  });

  it('reserves every row badge line while provider metadata loads', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: { status: 'loading' },
    });

    expect(providerTitles(root)).toHaveLength(3);
    expect(
      root.findAll(node => node.props.testID === 'provider-policy-badges-loading')
    ).toHaveLength(3);
  });

  it('normalizes a noncanonical initial location selection in the filter sheet', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilterSheetVisible: true,
      initialHeadquarters: ['us'],
    });

    const choiceRow = () =>
      root
        .findAll(node => Object.is(node.type, 'ChoiceRow'))
        .find(choice => choice.props.testID === 'provider-filter-location-US');
    const selected = () => choiceRow()?.props.selected;
    expect(selected()).toBe(true);
    const unitedStates = choiceRow();
    assert.isDefined(unitedStates);
    act(() => {
      (unitedStates.props.onPress as () => void)();
    });
    expect(selected()).toBe(false);
    expect(visibleTexts(root)).not.toContain('Location: United States');
  });

  it('renders multi-select headquarters choices in the filter sheet', async () => {
    const root = await mount(PROVIDERS, NAMES, {
      metadata: readyMetadata(FIXTURE_SUMMARIES),
      initialFilterSheetVisible: true,
      initialHeadquarters: ['US'],
    });

    const choices = root.findAll(node => Object.is(node.type, 'ChoiceRow'));
    expect(choices.map(choice => choice.props.label)).toEqual([
      'Germany',
      'Switzerland',
      'United States',
    ]);
    const unitedStates = choices.find(
      choice => choice.props.testID === 'provider-filter-location-US'
    );
    expect(unitedStates?.props.selected).toBe(true);
    const germany = choices.find(choice => choice.props.testID === 'provider-filter-location-DE');
    expect(germany?.props.selected).toBe(false);
    assert.isDefined(germany);
    act(() => {
      (germany.props.onPress as () => void)();
    });
    expect(visibleTexts(root)).toContain('Location: Germany');
  });
});

describe('ModelAllowList rows', () => {
  it('shows exempt models on and read-only, outside the disabled-only filter', async () => {
    const root = await mountModelList([
      ...MODELS,
      { id: 'kilo-auto/free', name: 'Auto', exempt: true },
    ]);
    const [model, auto] = root.findAllByType('PreferenceRow' as never);
    const [allowAll] = root.findAllByType('Button' as never);
    assert.isDefined(auto);
    assert.isDefined(allowAll);
    expect(model?.props).toMatchObject({ value: false, disabled: false });
    expect(auto.props).toMatchObject({ value: true, disabled: true });
    act(() => {
      (auto.props.onValueChange as (next: boolean) => void)(false);
      (allowAll.props.onPress as () => void)();
    });
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...DRAFT, modelAllowList: [MODELS[0]?.id] });
    act(() => {
      (root.findByType('FilterChip' as never).props.onPress as () => void)();
    });
    expect(rows(root)).toEqual([
      { title: 'Claude Sonnet 4', subtitle: 'anthropic/claude-sonnet-4' },
    ]);
  });

  it('titles a model whose name equals its id without repeating it', async () => {
    const root = await mountModelList([
      { id: 'fixture-anthropic/model', name: 'fixture-anthropic/model' },
    ]);

    expect(rows(root)).toEqual([{ title: 'fixture-anthropic/model', subtitle: undefined }]);
  });

  it('draws the id as the second line when the name says something else', async () => {
    const root = await mountModelList([{ id: 'fake-deterministic', name: 'Fake Deterministic' }]);

    expect(rows(root)).toEqual([{ title: 'Fake Deterministic', subtitle: 'fake-deterministic' }]);
  });

  it('keeps the retirement note of a row whose name equals its id', async () => {
    const model = {
      id: 'fixture-anthropic/model',
      name: 'fixture-anthropic/model',
      retiresOn: '2026-11-20',
    };
    const root = await mountModelList([model]);

    // The note is a fact of its own, so dropping the duplicate subtitle must
    // not cost the row its retirement date.
    expect(rows(root)).toEqual([{ title: 'fixture-anthropic/model', subtitle: undefined }]);
    expect(root.findByType('PreferenceRow' as never).props.note).toBe(modelRowNote(model, i18n.t));
  });
});

// A filtered result's empty state is centred in the list's viewport, so the
// viewport must end above the software keyboard. The frame reserves the IME
// band while the keyboard is up, and the tab-bar band — which hides with the
// keyboard — while it is down.
describe('Model access lists keyboard frame', () => {
  it('reserves the tab-bar band in both list frames while the keyboard is down', async () => {
    const root = await mountBothLists();

    expect(listFrames(root)).toHaveLength(2);
    expect(frameMargins(root)).toEqual([frame.tabBarHeight, frame.tabBarHeight]);
  });

  it('replaces the tab-bar band with the keyboard band in both list frames', async () => {
    const root = await mountBothLists();
    expect(frameMargins(root)).toEqual([frame.tabBarHeight, frame.tabBarHeight]);
    const factoryCount = reanimated.styleFactories.length;
    const factories = reanimated.styleFactories.slice(-2);
    const liveMargins = () =>
      factories.map(factory => factory().marginBottom as number | undefined);

    // Every keyboard animation frame moves both frames on the UI thread with
    // no JS re-render or new animated style factory.
    for (let animationFrame = 1; animationFrame <= 60; animationFrame += 1) {
      const height = Math.round((frame.keyboardHeight * animationFrame) / 60);
      keyboardMotion.height.value = height;
      keyboardMotion.progress.value = animationFrame / 60;
      expect(liveMargins()).toEqual([height, height]);
    }
    expect(reanimated.styleFactories.length).toBe(factoryCount);

    keyboardMotion.height.value = frame.keyboardHeight;
    keyboardMotion.progress.value = 1;
    expect(liveMargins()).toEqual([frame.keyboardHeight, frame.keyboardHeight]);
    // The bar hides with the keyboard, so its band is replaced, never stacked.
    expect(liveMargins()).not.toContain(frame.tabBarHeight);
    expect(reanimated.styleFactories.length).toBe(factoryCount);
  });

  it('keeps the trailing gap on the list content and grows it to the viewport', async () => {
    const root = await mountBothLists();

    expect(listContentStyles(root)).toEqual([
      { flexGrow: 1, paddingBottom: TAB_SCREEN_TRAILING_GAP },
      { flexGrow: 1, paddingBottom: TAB_SCREEN_TRAILING_GAP },
    ]);
    // The band lives on the frame alone; leaving it on the content as well
    // would double the reserve.
    expect(listContentStyles(root)).not.toContainEqual({
      flexGrow: 1,
      paddingBottom: frame.tabBarHeight + TAB_SCREEN_TRAILING_GAP,
    });
  });
});
