/* eslint-disable max-lines -- the sheet states and connected search contracts share one mounted suite */
import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { type UsageScope, useUsageFilterSuggestions } from '@/lib/hooks/use-usage-analytics';
import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { foldForSearch } from '../../i18n/fold-for-search';
import { UsageFilterSheet, UsageFilterSheetView } from './usage-filter-sheet';
import {
  addUsageFilter,
  clearUsageFilters,
  type UsageDimension,
  type UsageFilterDirection,
  type UsageFilters,
} from './usage-filters';

const org = vi.hoisted(() => ({
  calls: [] as unknown[][],
  result: {
    data: undefined as
      | { members: { id: string; status: string; email?: string; name?: string }[] }
      | undefined,
    isPending: false,
  },
}));

const windowState = vi.hoisted(() => ({ fontScale: 1 }));
const flashListHandle = vi.hoisted(() => ({ scrollToOffset: vi.fn() }));

vi.mock('@shopify/flash-list', async () => {
  // `vi.mock` factories are hoisted above this file's imports, so `react` has
  // to be loaded from inside the factory rather than at the top of the module.
  const React = await import('react');
  return {
    FlashList: React.forwardRef(
      (
        listProps: {
          data?: readonly { key: string; label: string }[];
          renderItem?: (info: {
            item: { key: string; label: string };
            index: number;
          }) => React.ReactNode;
          keyExtractor?: (item: { key: string; label: string }, index: number) => string;
        },
        ref
      ) => {
        React.useImperativeHandle(ref, () => ({ scrollToOffset: flashListHandle.scrollToOffset }));
        const rows = (listProps.data ?? []).map((item, index) =>
          React.createElement(
            React.Fragment,
            { key: listProps.keyExtractor ? listProps.keyExtractor(item, index) : String(index) },
            listProps.renderItem ? listProps.renderItem({ item, index }) : null
          )
        );
        return React.createElement('FlashList', listProps, ...rows);
      }
    ),
  };
});
vi.mock('react-native', () => ({
  I18nManager: { isRTL: false },
  Platform: { OS: 'ios' },
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({
    fontScale: windowState.fontScale,
    height: 844,
    scale: 2,
    width: 390,
  }),
}));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/segmented-control', () => ({ SegmentedControl: 'SegmentedControl' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/row-group', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/components/ui/row-group');
  return { ...actual, RowGroup: 'RowGroup', RowGroupItem: 'RowGroupItem' };
});
vi.mock('../../i18n/fold-for-search', async () => {
  const actual = await vi.importActual<{ foldForSearch: (value: string) => string }>(
    '../../i18n/fold-for-search'
  );
  return { foldForSearch: vi.fn(actual.foldForSearch) };
});
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/ui/icons', () => ({ SearchX: 'SearchX' }));
vi.mock('@/lib/hooks/use-usage-analytics', () => ({ useUsageFilterSuggestions: vi.fn() }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgWithMembers: (...args: unknown[]) => {
    org.calls.push(args);
    return org.result;
  },
}));

const PERSONAL: UsageScope = { kind: 'personal' };
const ORG: UsageScope = { kind: 'organization', organizationId: 'org-1', orgWide: true };

afterEach(() => {
  org.result = { data: undefined, isPending: false };
  org.calls = [];
  windowState.fontScale = 1;
  flashListHandle.scrollToOffset.mockReset();
  vi.mocked(useUsageFilterSuggestions).mockReset();
  vi.mocked(foldForSearch).mockClear();
});

type SuggestionState = {
  keys: readonly string[];
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => void;
};

function suggestions(overrides: Partial<SuggestionState> = {}): SuggestionState {
  return {
    keys: [],
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: vi.fn((): void => undefined),
    ...overrides,
  };
}

type ViewProps = {
  visible?: boolean;
  onClose?: () => void;
  scope?: UsageScope;
  filters?: UsageFilters;
  dimension?: UsageDimension;
  direction?: UsageFilterDirection;
  search?: string;
  onDimensionChange?: (dimension: UsageDimension) => void;
  onDirectionChange?: (direction: UsageFilterDirection) => void;
  onSearchChange?: (search: string) => void;
  onAddFilter?: (dimension: UsageDimension, direction: UsageFilterDirection, value: string) => void;
  suggestions?: SuggestionState;
};

function props(overrides: ViewProps = {}) {
  return {
    visible: true,
    onClose: vi.fn(),
    scope: PERSONAL,
    filters: clearUsageFilters(),
    dimension: 'feature' as UsageDimension,
    direction: 'include' as UsageFilterDirection,
    search: '',
    onDimensionChange: vi.fn(),
    onDirectionChange: vi.fn(),
    onSearchChange: vi.fn(),
    onAddFilter: vi.fn(),
    suggestions: suggestions({ keys: ['code-review', 'slack'] }),
    ...overrides,
  };
}

const type = (name: string) => (node: { type: unknown }) => Object.is(node.type, name);

describe('UsageFilterSheetView states', () => {
  it('shows row skeletons while suggestions load', async () => {
    const ui = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ suggestions: suggestions({ isLoading: true }) }))
    );
    expect(ui.renderer.root.findAll(type('RowSkeleton'))).toHaveLength(5);
    expect(ui.renderer.root.findAll(type('EmptyState'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('QueryError'))).toHaveLength(0);
    ui.unmount();
  });

  it('shows the empty state when the dimension has no values', async () => {
    const ui = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ suggestions: suggestions({ keys: [] }) }))
    );
    expect(ui.renderer.root.findAll(type('EmptyState'))).toHaveLength(1);
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(0);
    ui.unmount();
  });

  it('shows the error state and retries its query', async () => {
    const refetch = vi.fn((): void => undefined);
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          suggestions: suggestions({
            error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'failed' } },
            refetch,
          }),
        })
      )
    );
    const error = ui.renderer.root.findAll(type('QueryError'));
    expect(error).toHaveLength(1);
    expect(error[0]?.props.variant).toBe('server');
    expect(error[0]?.props.onRetry).toBe(refetch);
    ui.unmount();
  });

  it('lists happy suggestions and adds the pressed value in the chosen direction', async () => {
    const onAddFilter = vi.fn((): void => undefined);
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          dimension: 'model',
          direction: 'exclude',
          onAddFilter,
          suggestions: suggestions({ keys: ['acme/model', 'acme/other'] }),
        })
      )
    );
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual(['acme/model', 'acme/other']);
    expect(rows[0]?.props.multi).toBe(true);
    const firstRow = rows[0];
    if (firstRow === undefined) {
      throw new Error('expected a suggestion row');
    }
    (firstRow.props.onPress as () => void)();
    expect(onAddFilter).toHaveBeenCalledWith('model', 'exclude', 'acme/model');
    ui.unmount();
  });

  it('marks an active value selected and disabled', async () => {
    const filters = addUsageFilter(clearUsageFilters(), 'feature', 'include', 'code-review');
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, props({ filters })));
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(rows[0]?.props.selected).toBe(true);
    expect(rows[0]?.props.disabled).toBe(true);
    expect(rows[1]?.props.selected).toBe(false);
    ui.unmount();
  });

  it('resolves organization-wide user suggestions through member labels', async () => {
    org.result = {
      data: {
        members: [{ id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' }],
      },
      isPending: false,
    };
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          scope: ORG,
          dimension: 'user',
          suggestions: suggestions({ keys: ['user-1', 'missing-user'] }),
        })
      )
    );
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual(['ada@example.com', 'missing-user']);
    expect(org.calls.at(-1)).toEqual(['org-1']);
    ui.unmount();
  });

  it('keeps resolved user labels while dismissing then drops the member lookup', async () => {
    org.result = {
      data: {
        members: [{ id: 'user-1', status: 'active', email: 'ada@example.com', name: 'Ada' }],
      },
      isPending: false,
    };
    const viewProps = props({
      visible: true,
      scope: ORG,
      dimension: 'user',
      suggestions: suggestions({ keys: ['user-1'] }),
    });
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, viewProps));
    const updateVisible = (visible: boolean) => {
      act(() => {
        ui.renderer.update(
          createElement(
            QueryClientProvider,
            { client: ui.queryClient },
            createElement(UsageFilterSheetView, { ...viewProps, visible })
          )
        );
      });
    };
    updateVisible(false);
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual(['ada@example.com']);
    expect(org.calls.at(-1)).toEqual(['org-1']);

    const sheet = ui.renderer.root.findAll(type('Sheet'))[0];
    if (sheet === undefined) {
      throw new Error('expected a sheet');
    }
    act(() => {
      (sheet.props.onDismiss as () => void)();
    });
    expect(org.calls.at(-1)).toEqual([null]);
    ui.unmount();
  });

  it('folds diacritics and compatibility forms when filtering suggestions', async () => {
    const accented = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          search: 'espanol',
          suggestions: suggestions({ keys: ['Español', 'plain'] }),
        })
      )
    );
    const accentedRows = accented.renderer.root.findAll(type('ChoiceRow'));
    expect(accentedRows.map(row => row.props.label)).toEqual(['Español']);
    accented.unmount();

    const compatibility = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          search: 'turkce',
          suggestions: suggestions({ keys: ['Ｔürkçe', 'plain'] }),
        })
      )
    );
    const compatibilityRows = compatibility.renderer.root.findAll(type('ChoiceRow'));
    expect(compatibilityRows.map(row => row.props.label)).toEqual(['Ｔürkçe']);
    compatibility.unmount();
  });

  it('renders inference provider suggestions with display labels and adds raw keys', async () => {
    const onAddFilter = vi.fn((): void => undefined);
    const filters = addUsageFilter(clearUsageFilters(), 'inferenceProvider', 'include', 'bedrock');
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          dimension: 'inferenceProvider',
          filters,
          onAddFilter,
          suggestions: suggestions({
            keys: ['bedrock', 'wandb', 'custom-provider'],
          }),
        })
      )
    );
    const rows = ui.renderer.root.findAll(type('ChoiceRow'));
    expect(rows.map(row => row.props.label)).toEqual([
      'Amazon Bedrock',
      'Weights & Biases',
      'Custom Provider',
    ]);
    expect(rows[0]?.props.selected).toBe(true);
    expect(rows[0]?.props.disabled).toBe(true);
    const wandbRow = rows[1];
    if (wandbRow === undefined) {
      throw new Error('expected a suggestion row');
    }
    (wandbRow.props.onPress as () => void)();
    expect(onAddFilter).toHaveBeenCalledWith('inferenceProvider', 'include', 'wandb');
    ui.unmount();
  });

  it('searches inference providers by folded display label and raw key', async () => {
    const labelMatch = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          dimension: 'inferenceProvider',
          search: 'amazon',
          suggestions: suggestions({ keys: ['bedrock', 'wandb', 'custom-provider'] }),
        })
      )
    );
    expect(labelMatch.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual(
      ['Amazon Bedrock']
    );
    labelMatch.unmount();

    const weightsMatch = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          dimension: 'inferenceProvider',
          search: 'weights',
          suggestions: suggestions({ keys: ['bedrock', 'wandb', 'custom-provider'] }),
        })
      )
    );
    expect(
      weightsMatch.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)
    ).toEqual(['Weights & Biases']);
    weightsMatch.unmount();

    const rawKeyMatch = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          dimension: 'inferenceProvider',
          search: 'wandb',
          suggestions: suggestions({ keys: ['bedrock', 'wandb', 'custom-provider'] }),
        })
      )
    );
    expect(
      rawKeyMatch.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)
    ).toEqual(['Weights & Biases']);
    rawKeyMatch.unmount();
  });

  it('virtualizes grouped suggestion rows in a bounded FlashList', async () => {
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          suggestions: suggestions({ keys: ['acme/one', 'acme/two', 'acme/three'] }),
        })
      )
    );
    const list = ui.renderer.root.findAll(type('FlashList'))[0];
    if (list === undefined) {
      throw new Error('expected a FlashList');
    }
    const style = list.props.style as { flex?: number; height?: number };
    expect(style.flex).toBe(0);
    expect(typeof style.height).toBe('number');
    expect(style.height).toBeLessThanOrEqual(384);
    expect(ui.renderer.root.findAll(type('RowGroup'))).toHaveLength(0);
    expect(
      ui.renderer.root.findAll(type('RowGroupItem')).map(group => group.props.position)
    ).toEqual(['first', 'middle', 'last']);
    ui.unmount();

    const single = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({ suggestions: suggestions({ keys: ['acme/only'] }) })
      )
    );
    expect(
      single.renderer.root.findAll(type('RowGroupItem')).map(group => group.props.position)
    ).toEqual(['only']);
    single.unmount();
  });

  it('sizes the viewport from the row geometry and font scale', async () => {
    const twoRows = suggestions({ keys: ['acme/one', 'acme/two'] });
    const atDefault = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ suggestions: twoRows }))
    );
    expect(atDefault.renderer.root.findAll(type('FlashList'))[0]?.props.style).toEqual({
      flex: 0,
      height: 96.5,
    });
    atDefault.unmount();

    windowState.fontScale = 2;
    const atLargeText = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ suggestions: twoRows }))
    );
    expect(atLargeText.renderer.root.findAll(type('FlashList'))[0]?.props.style).toEqual({
      flex: 0,
      height: 112.5,
    });
    atLargeText.unmount();

    windowState.fontScale = 1;
    const sevenRows = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          suggestions: suggestions({
            keys: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
          }),
        })
      )
    );
    expect(sevenRows.renderer.root.findAll(type('FlashList'))[0]?.props.style).toEqual({
      flex: 0,
      height: 339,
    });
    sevenRows.unmount();

    const eightRows = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({
          suggestions: suggestions({
            keys: ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'],
          }),
        })
      )
    );
    expect(eightRows.renderer.root.findAll(type('FlashList'))[0]?.props.style).toEqual({
      flex: 0,
      height: 384,
    });
    eightRows.unmount();
  });

  it('uses the measured height of a wrapped suggestion row', async () => {
    const ui = await renderWithProviders(
      createElement(
        UsageFilterSheetView,
        props({ suggestions: suggestions({ keys: ['acme/one', 'acme/two'] }) })
      )
    );
    const firstRow = ui.renderer.root.findAll(type('RowGroupItem'))[0];
    if (firstRow === undefined) {
      throw new Error('expected a suggestion row');
    }
    const onLayout = firstRow.props.onLayout as (event: {
      nativeEvent: { layout: { height: number } };
    }) => void;
    act(() => {
      onLayout({ nativeEvent: { layout: { height: 84 } } });
    });
    expect(ui.renderer.root.findAll(type('FlashList'))[0]?.props.style).toEqual({
      flex: 0,
      height: 132,
    });
    ui.unmount();
  });

  it('resets the list to the top on search and dimension changes but not filters', async () => {
    let viewProps = props({ suggestions: suggestions({ keys: ['code-review', 'slack'] }) });
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, viewProps));
    const update = (overrides: ViewProps) => {
      viewProps = { ...viewProps, ...overrides };
      act(() => {
        ui.renderer.update(
          createElement(
            QueryClientProvider,
            { client: ui.queryClient },
            createElement(UsageFilterSheetView, viewProps)
          )
        );
      });
    };

    flashListHandle.scrollToOffset.mockClear();
    update({ search: 'code' });
    expect(flashListHandle.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });

    flashListHandle.scrollToOffset.mockClear();
    update({
      filters: addUsageFilter(clearUsageFilters(), 'feature', 'include', 'slack'),
    });
    expect(flashListHandle.scrollToOffset).not.toHaveBeenCalled();

    flashListHandle.scrollToOffset.mockClear();
    // Only the dimension changes: the search stays the same, so this proves
    // the dimension itself resets the offset.
    update({ dimension: 'model' });
    expect(flashListHandle.scrollToOffset).toHaveBeenCalledWith({ offset: 0, animated: false });
    ui.unmount();
  });

  it('keeps the search field mounted across body state transitions', async () => {
    const viewProps = props({ suggestions: suggestions({ isLoading: true, keys: [] }) });
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, viewProps));
    const field = ui.renderer.root.findAll(type('SearchField'))[0];
    if (field === undefined) {
      throw new Error('expected a search field');
    }
    act(() => {
      ui.renderer.update(
        createElement(
          QueryClientProvider,
          { client: ui.queryClient },
          createElement(UsageFilterSheetView, {
            ...viewProps,
            suggestions: suggestions({ keys: ['code-review'] }),
          })
        )
      );
    });
    expect(ui.renderer.root.findAll(type('SearchField'))[0]).toBe(field);
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(1);
    ui.unmount();
  });

  it('does no suggestion work or child rendering while closed', async () => {
    const fold = vi.mocked(foldForSearch);
    fold.mockClear();
    const viewProps = props({
      visible: false,
      suggestions: suggestions({ keys: ['code-review', 'slack'] }),
    });
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, viewProps));
    expect(ui.renderer.root.findAll(type('Sheet'))).toHaveLength(1);
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('FlashList'))).toHaveLength(0);
    expect(ui.renderer.root.findAll(type('SearchField'))).toHaveLength(0);
    expect(fold).not.toHaveBeenCalled();

    act(() => {
      ui.renderer.update(
        createElement(
          QueryClientProvider,
          { client: ui.queryClient },
          createElement(UsageFilterSheetView, { ...viewProps, visible: true })
        )
      );
    });
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(2);
    expect(fold).toHaveBeenCalled();
    ui.unmount();
  });

  it('does not refold suggestions on search or direction changes', async () => {
    const keys = ['code-review', 'slack', 'design'];
    const viewProps = props({ suggestions: suggestions({ keys }) });
    const ui = await renderWithProviders(createElement(UsageFilterSheetView, viewProps));
    const fold = vi.mocked(foldForSearch);
    const update = (overrides: ViewProps) => {
      act(() => {
        ui.renderer.update(
          createElement(
            QueryClientProvider,
            { client: ui.queryClient },
            createElement(UsageFilterSheetView, { ...viewProps, ...overrides })
          )
        );
      });
    };

    fold.mockClear();
    update({ search: 'code' });
    expect(fold.mock.calls.map(([value]) => value)).toEqual(['code']);
    expect(ui.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual([
      'code-review',
    ]);

    fold.mockClear();
    const filters = addUsageFilter(clearUsageFilters(), 'feature', 'include', 'slack');
    update({ search: 'code', filters, direction: 'exclude' });
    expect(fold).not.toHaveBeenCalled();
    expect(ui.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual([
      'code-review',
    ]);
    ui.unmount();
  });

  it('offers user only in an organization-wide scope and both directions', async () => {
    const personal = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ scope: PERSONAL }))
    );
    const personalDirection = personal.renderer.root.findAll(type('SegmentedControl'));
    expect(personalDirection).toHaveLength(1);
    const directionOptions = personalDirection[0]?.props.options as { value: string }[] | undefined;
    expect(directionOptions?.map(o => o.value)).toEqual(['include', 'exclude']);
    const personalStrip = personal.renderer.root
      .findAll(type('ScrollView'))
      .find(node => node.props.accessibilityRole === 'tablist');
    expect(personalStrip?.props.horizontal).toBe(true);
    expect(personalStrip?.props.accessibilityLabel).toBe(i18n.t('usage.filters.dimensionPicker'));
    const personalChips = personal.renderer.root.findAll(type('FilterChip'));
    const personalDimensions = personalChips.map(chip =>
      String(chip.props.testID).replace('usage-filter-dimension-', '')
    );
    expect(personalDimensions).toEqual([
      'feature',
      'model',
      'mode',
      'inferenceProvider',
      'project',
    ]);
    personal.unmount();

    const wide = await renderWithProviders(
      createElement(UsageFilterSheetView, props({ scope: ORG }))
    );
    const wideChips = wide.renderer.root.findAll(type('FilterChip'));
    const wideDimensions = wideChips.map(chip =>
      String(chip.props.testID).replace('usage-filter-dimension-', '')
    );
    expect(wideDimensions).toContain('user');
    expect(wideDimensions).toHaveLength(6);
    wide.unmount();
  });
});

describe('UsageFilterSheet connected search state', () => {
  it('forwards the selected cost basis to the suggestion query', async () => {
    vi.mocked(useUsageFilterSuggestions).mockReturnValue({
      keys: [],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn((): void => undefined),
    });
    const connectedProps = {
      visible: true,
      onClose: vi.fn(),
      scope: PERSONAL,
      range: '7d' as const,
      filters: clearUsageFilters(),
      onAddFilter: vi.fn(),
    };
    const ui = await renderWithProviders(createElement(UsageFilterSheet, connectedProps));
    expect(vi.mocked(useUsageFilterSuggestions)).toHaveBeenLastCalledWith(
      PERSONAL,
      '7d',
      'feature',
      true,
      'cost'
    );
    act(() => {
      ui.renderer.update(
        createElement(
          QueryClientProvider,
          { client: ui.queryClient },
          createElement(UsageFilterSheet, { ...connectedProps, costSource: 'market' })
        )
      );
    });
    expect(vi.mocked(useUsageFilterSuggestions)).toHaveBeenLastCalledWith(
      PERSONAL,
      '7d',
      'feature',
      true,
      'market'
    );
    ui.unmount();
  });

  it('clears the search query when the sheet closes', async () => {
    vi.mocked(useUsageFilterSuggestions).mockReturnValue({
      keys: ['code-review', 'slack'],
      isLoading: false,
      isFetching: false,
      error: null,
      refetch: vi.fn((): void => undefined),
    });
    const connectedProps = {
      onClose: vi.fn(),
      scope: PERSONAL,
      range: '7d' as const,
      filters: clearUsageFilters(),
      onAddFilter: vi.fn(),
    };
    const ui = await renderWithProviders(
      createElement(UsageFilterSheet, { ...connectedProps, visible: true })
    );
    // Keep the provider at the root so updating `visible` preserves the
    // connected sheet's state instead of remounting it.
    const updateVisible = (visible: boolean) => {
      act(() => {
        ui.renderer.update(
          createElement(
            QueryClientProvider,
            { client: ui.queryClient },
            createElement(UsageFilterSheet, { ...connectedProps, visible })
          )
        );
      });
    };
    const searchField = () => ui.renderer.root.findAll(type('SearchField'))[0];
    const changeSearchText = (text: string) => {
      const field = searchField();
      if (field === undefined) {
        throw new Error('expected a search field');
      }
      (field.props.onChangeText as (text: string) => void)(text);
    };

    expect(searchField()?.props.hasText).toBe(false);
    act(() => {
      changeSearchText('code');
    });
    expect(searchField()?.props.hasText).toBe(true);
    expect(ui.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual([
      'code-review',
    ]);

    updateVisible(false);
    expect(searchField()?.props.hasText).toBe(true);
    expect(ui.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual([
      'code-review',
    ]);

    const sheet = ui.renderer.root.findAll(type('Sheet'))[0];
    if (sheet === undefined) {
      throw new Error('expected a sheet');
    }
    act(() => {
      (sheet.props.onDismiss as () => void)();
    });
    expect(searchField()).toBeUndefined();
    expect(ui.renderer.root.findAll(type('ChoiceRow'))).toHaveLength(0);

    updateVisible(true);
    expect(searchField()?.props.hasText).toBe(false);
    expect(ui.renderer.root.findAll(type('ChoiceRow')).map(row => row.props.label)).toEqual([
      'code-review',
      'slack',
    ]);
    ui.unmount();
  });
});
