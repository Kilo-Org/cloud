import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { i18n } from '@/i18n';
import {
  countryLabel,
  NO_PROVIDER_FILTERS,
  type ProviderFiltersState,
} from '@/lib/organization/provider-filters';

import { ProviderFilterSheet, type ProviderFilterSheetDataState } from './provider-filter-sheet';

vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useWindowDimensions: () => ({ width: 390, height: 800 }),
}));
vi.mock('@/components/ui/sheet', async () => {
  const React = await import('react');
  return {
    Sheet: (props: { visible: boolean; dismissGestures?: boolean; children?: React.ReactNode }) =>
      React.createElement(
        'Sheet',
        { visible: props.visible, dismissGestures: props.dismissGestures },
        props.children
      ),
  };
});
vi.mock('@/components/sheet-header', async () => {
  const React = await import('react');
  return {
    SheetHeader: (props: Record<string, unknown>) => React.createElement('SheetHeader', props),
  };
});
vi.mock('@/components/query-error', async () => {
  const React = await import('react');
  return {
    QueryError: (props: Record<string, unknown>) => React.createElement('QueryError', props),
  };
});
vi.mock('@/components/ui/button', async () => {
  const React = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: React.ReactNode }) =>
      React.createElement('Button', props, props.children),
  };
});
vi.mock('@/components/ui/choice-row', () => ({ ChoiceRow: 'ChoiceRow' }));
vi.mock('@/components/ui/filter-chip', () => ({ FilterChip: 'FilterChip' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', async () => {
  const React = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: React.ReactNode }) =>
      React.createElement('Text', props, props.children),
  };
});

const noop = () => undefined;

let renderer: ReactTestRenderer | undefined = undefined;

async function mount(
  state: ProviderFilterSheetDataState,
  filters: ProviderFiltersState = NO_PROVIDER_FILTERS,
  onFiltersChange: (next: ProviderFiltersState) => void = vi.fn()
) {
  const view = await renderWithProviders(
    createElement(ProviderFilterSheet, {
      visible: true,
      onClose: noop,
      filters,
      onFiltersChange,
      state,
    })
  );
  renderer = view.renderer;
  return view.renderer.root;
}

function buttonWithText(root: ReactTestRenderer['root'], label: string) {
  return root
    .findAllByType('Button' as never)
    .find(button =>
      button.findAllByType('Text' as never).some(text => text.props.children === label)
    );
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
});

describe('ProviderFilterSheet states', () => {
  it('renders loading skeletons while the catalog snapshot is pending', async () => {
    const root = await mount({ status: 'loading' });

    expect(root.findAllByType('RowSkeleton' as never).length).toBeGreaterThan(0);
    expect(root.findAllByType('QueryError' as never)).toHaveLength(0);
    expect(root.findAllByType('FilterChip' as never)).toHaveLength(0);
    expect(root.findByType('PreferenceRow' as never).props.title).toBe(
      i18n.t('organizationModelAccess.providerEnabledOnly')
    );
  });

  it('renders the retryable error state', async () => {
    const onRetry = vi.fn<() => void>();
    const root = await mount({ status: 'error', isFetching: true, onRetry });

    const error = root.findByType('QueryError' as never);
    expect(error.props.message).toBe(i18n.t('organizationModelAccess.providersUnavailable'));
    expect(error.props.isRetrying).toBe(true);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders the empty provider-location state while keeping policy filters', async () => {
    const root = await mount({ status: 'ready', headquartersOptions: [] });

    const copy = root.findAllByType('Text' as never).map(node => node.props.children);
    expect(copy).toContain(i18n.t('organizationModelAccess.providerHeadquartersEmpty'));
    expect(root.findAllByType('ChoiceRow' as never)).toHaveLength(0);
    expect(root.findAllByType('FilterChip' as never)).toHaveLength(6);
  });

  it('bounds the scrolling body so every location and Clear filters stay reachable', async () => {
    const root = await mount(
      { status: 'ready', headquartersOptions: ['DE', 'US'] },
      { ...NO_PROVIDER_FILTERS, enabledOnly: true }
    );

    const scroll = root.findByType('ScrollView' as never);
    expect(scroll.props.style).toEqual({ maxHeight: 400 });
  });

  it('renders policy choices, locations and enabled-only in the happy state', async () => {
    const root = await mount({
      status: 'ready',
      headquartersOptions: ['DE', 'US'],
    });

    const choices = root.findAllByType('ChoiceRow' as never);
    expect(choices.map(choice => choice.props.label)).toEqual([
      countryLabel('DE'),
      countryLabel('US'),
    ]);
    expect(choices[0]?.props.multi).toBe(true);
    expect(root.findByType('Sheet' as never).props.dismissGestures).toBe(false);
  });
});

describe('ProviderFilterSheet controls', () => {
  it('updates enabled-only, policy and headquarters selections through callbacks', async () => {
    const onFiltersChange = vi.fn<(next: ProviderFiltersState) => void>();
    const root = await mount(
      { status: 'ready', headquartersOptions: ['DE', 'US'] },
      NO_PROVIDER_FILTERS,
      onFiltersChange
    );

    act(() => {
      (root.findByType('PreferenceRow' as never).props.onValueChange as (next: boolean) => void)(
        true
      );
    });
    expect(onFiltersChange).toHaveBeenLastCalledWith({ ...NO_PROVIDER_FILTERS, enabledOnly: true });

    const reportedChip = root
      .findAllByType('FilterChip' as never)
      .find(chip => chip.props.label === i18n.t('organizationModelAccess.providerPolicyReported'));
    expect(reportedChip).toBeDefined();
    if (reportedChip === undefined) {
      throw new Error('expected reported chip');
    }
    act(() => {
      (reportedChip.props.onPress as () => void)();
    });
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      ...NO_PROVIDER_FILTERS,
      noTraining: 'yes',
    });

    const firstHeadquarters = root.findAllByType('ChoiceRow' as never)[0];
    expect(firstHeadquarters).toBeDefined();
    if (firstHeadquarters === undefined) {
      throw new Error('expected headquarters choice');
    }
    act(() => {
      (firstHeadquarters.props.onPress as () => void)();
    });
    expect(onFiltersChange).toHaveBeenLastCalledWith({
      ...NO_PROVIDER_FILTERS,
      headquarters: ['DE'],
    });
  });

  it('offers Clear filters only while a filter is active and resets it', async () => {
    const onFiltersChange = vi.fn<(next: ProviderFiltersState) => void>();
    const root = await mount(
      { status: 'ready', headquartersOptions: ['US'] },
      { ...NO_PROVIDER_FILTERS, enabledOnly: true },
      onFiltersChange
    );

    const clear = buttonWithText(root, i18n.t('common.clearFilters'));
    expect(clear).toBeDefined();
    if (clear === undefined) {
      throw new Error('expected clear filters button');
    }
    act(() => {
      (clear.props.onPress as () => void)();
    });
    expect(onFiltersChange).toHaveBeenLastCalledWith(NO_PROVIDER_FILTERS);
  });

  it('hides Clear filters while no filter is active', async () => {
    const root = await mount({ status: 'ready', headquartersOptions: ['US'] });

    expect(buttonWithText(root, i18n.t('common.clearFilters'))).toBeUndefined();
  });
});
