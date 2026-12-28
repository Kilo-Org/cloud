/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import { DetailScreenScrollView } from '@/components/detail-screen';
import { ScreenHeader } from '@/components/screen-header';
import { type UsageScope } from '@/lib/hooks/use-usage-analytics';
import { SCREEN_BODY_CLASS } from '@/lib/layout';

import { UsageFilterSheetView } from './usage-filter-sheet';
import {
  type ActiveUsageFilter,
  addUsageFilter,
  clearUsageFilters,
  removeUsageFilter,
  type UsageDimension,
  type UsageFilterDirection,
  type UsageFilters,
} from './usage-filters';
import { UsageFiltersBar } from './usage-filters-bar';

const STATES = ['filtered', 'sheet-happy', 'sheet-empty', 'sheet-loading', 'sheet-error'] as const;
type FixtureState = (typeof STATES)[number];

const PERSONAL_SCOPE: UsageScope = { kind: 'personal' };
const ORG_SCOPE: UsageScope = {
  kind: 'organization',
  organizationId: 'org-fixture',
  orgWide: true,
};

const HAPPY_KEYS = ['code-review', 'slack', 'cli', 'vscode'] as const;

function normalizeState(state: string | undefined): FixtureState {
  return STATES.find(candidate => candidate === state) ?? 'filtered';
}

function fixtureFilters(active: FixtureState): UsageFilters {
  if (active === 'filtered' || active === 'sheet-happy') {
    return addUsageFilter(
      addUsageFilter(clearUsageFilters(), 'model', 'include', 'anthropic/claude-sonnet-4'),
      'feature',
      'exclude',
      'code-review'
    );
  }
  return clearUsageFilters();
}

type FixtureSuggestions = {
  keys: readonly string[];
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => void;
};

function fixtureSuggestions(active: FixtureState): FixtureSuggestions {
  const empty: FixtureSuggestions = {
    keys: [],
    isLoading: false,
    isFetching: false,
    error: null,
    refetch: () => undefined,
  };
  if (active === 'sheet-happy') {
    return { ...empty, keys: HAPPY_KEYS };
  }
  if (active === 'sheet-loading') {
    return { ...empty, isLoading: true, isFetching: true };
  }
  if (active === 'sheet-error') {
    return {
      ...empty,
      error: { data: { code: 'INTERNAL_SERVER_ERROR', message: 'Fixture failure' } },
    };
  }
  return empty;
}

/**
 * Development-only renderer for the usage dimension filters. Each design-gate
 * link selects one still state (`filtered`, `sheet-happy`, `sheet-empty`,
 * `sheet-loading`, `sheet-error`) without touching a backend.
 */
export function UsageFiltersFixture({ state }: Readonly<{ state?: string }>) {
  const { t } = useTranslation();
  const active = normalizeState(state);
  const [filters, setFilters] = useState<UsageFilters>(() => fixtureFilters(active));
  const [sheetOpen, setSheetOpen] = useState(active.startsWith('sheet-'));
  const [dimension, setDimension] = useState<UsageDimension>('feature');
  const [direction, setDirection] = useState<UsageFilterDirection>('include');
  const [search, setSearch] = useState('');
  const scope = active.startsWith('sheet-') ? ORG_SCOPE : PERSONAL_SCOPE;
  const suggestions = fixtureSuggestions(active);

  return (
    <View className="flex-1 bg-background">
      <ScreenHeader title={t('usage.title')} />
      <DetailScreenScrollView
        className="flex-1"
        contentContainerClassName={SCREEN_BODY_CLASS}
        showsVerticalScrollIndicator={false}
      >
        <UsageFiltersBar
          scope={scope}
          filters={filters}
          onOpenSheet={() => {
            setSheetOpen(true);
          }}
          onRemoveFilter={(filter: ActiveUsageFilter) => {
            setFilters(current =>
              removeUsageFilter(current, filter.dimension, filter.direction, filter.value)
            );
          }}
          onClearAll={() => {
            setFilters(clearUsageFilters());
          }}
        />
      </DetailScreenScrollView>
      {sheetOpen ? (
        <UsageFilterSheetView
          visible
          onClose={() => {
            setSheetOpen(false);
          }}
          scope={scope}
          filters={filters}
          dimension={dimension}
          direction={direction}
          search={search}
          onDimensionChange={setDimension}
          onDirectionChange={setDirection}
          onSearchChange={setSearch}
          onAddFilter={(nextDimension, nextDirection, value) => {
            setFilters(current => addUsageFilter(current, nextDimension, nextDirection, value));
          }}
          suggestions={suggestions}
        />
      ) : null}
    </View>
  );
}
