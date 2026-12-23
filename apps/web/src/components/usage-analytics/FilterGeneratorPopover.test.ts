import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FilterGeneratorPopover, filterGeneratorSuggestions } from './FilterGeneratorPopover';
import { useResolveOrgUsers } from './hooks';

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    usageAnalytics: {
      getBreakdown: {
        queryOptions: (input: unknown) => ({ queryKey: ['usageAnalytics', 'getBreakdown', input] }),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: {
      breakdown: [{ key: 'user-1', label: 'alice@example.test', value: 10, percentage: 100 }],
      totalValue: 10,
      effectiveGranularity: 'day',
    },
    isLoading: false,
  }),
}));

jest.mock('./hooks', () => ({
  useResolveOrgUsers: jest.fn(() => ({ data: undefined, isLoading: false })),
}));

(globalThis as { React?: typeof React }).React = React;

describe('filterGeneratorSuggestions', () => {
  it('uses the breakdown label for user suggestions', () => {
    expect(
      filterGeneratorSuggestions(
        [
          { key: 'user-1', label: 'alice@example.test' },
          { key: 'user-2', label: 'Bob' },
        ],
        'user',
        () => 'fallback'
      )
    ).toEqual([
      { key: 'user-1', label: 'alice@example.test' },
      { key: 'user-2', label: 'Bob' },
    ]);
  });

  it('falls back to the dimension label formatter and then the key for users', () => {
    expect(
      filterGeneratorSuggestions(
        [{ key: 'user-1' }, { key: 'user-2', label: '' }, { key: 'user-3', label: 'user-3' }],
        'user',
        (dimension, value) => `${dimension}:${value}`
      )
    ).toEqual([
      { key: 'user-1', label: 'user:user-1' },
      { key: 'user-2', label: 'user:user-2' },
      { key: 'user-3', label: 'user:user-3' },
    ]);
    expect(
      filterGeneratorSuggestions(
        [{ key: 'user-1', label: 'user-1' }],
        'user',
        (dimension, value) => `${dimension}:${value}`
      )
    ).toEqual([{ key: 'user-1', label: 'user:user-1' }]);
    expect(filterGeneratorSuggestions([{ key: 'user-1' }], 'user')).toEqual([
      { key: 'user-1', label: 'user-1' },
    ]);
  });

  it('keeps using the label formatter for non-user dimensions', () => {
    expect(
      filterGeneratorSuggestions(
        [{ key: 'alpha', label: 'alpha' }],
        'model',
        (dimension, value) => `${dimension}:${value}`
      )
    ).toEqual([{ key: 'alpha', label: 'model:alpha' }]);
  });
});

describe('FilterGeneratorPopover', () => {
  it('does not issue a separate org-user resolution query for suggestions', () => {
    jest.mocked(useResolveOrgUsers).mockClear();

    const markup = renderToStaticMarkup(
      React.createElement(FilterGeneratorPopover, {
        organizationId: 'org-1',
        organizationIds: null,
        dateRange: { startDate: '2026-12-11', endDate: '2026-12-18' },
        personalScope: 'personal-only',
        canFilterByUser: true,
        viewAs: 'org-wide',
        activeFilters: {
          features: [],
          excludedFeatures: [],
          models: [],
          excludedModels: [],
          modes: [],
          excludedModes: [],
          userIds: [],
          excludedUserIds: [],
          providers: [],
          excludedProviders: [],
          projects: [],
          excludedProjects: [],
        },
        onAdd: () => {},
        labelForDimensionValue: (_dimension, value) => `fallback:${value}`,
        costSource: 'cost',
      })
    );

    expect(markup).toContain('Add filter');
    expect(useResolveOrgUsers).not.toHaveBeenCalled();
  });
});
