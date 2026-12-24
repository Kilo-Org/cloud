import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

type BreakdownQueryInput = Record<string, unknown>;
type QueryOptionsCall = {
  enabled?: boolean;
  input?: BreakdownQueryInput;
};

const mockQueryOptionsCalls: QueryOptionsCall[] = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    usageAnalytics: {
      getBreakdown: {
        queryOptions: (input: BreakdownQueryInput) => ({
          queryKey: ['usageAnalytics.getBreakdown', input],
          input,
        }),
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { enabled?: boolean; input?: BreakdownQueryInput }) => {
    mockQueryOptionsCalls.push({ enabled: options.enabled, input: options.input });
    return { data: undefined, isLoading: false };
  },
}));

jest.mock('./hooks', () => ({
  useResolveOrgUsers: () => ({ data: undefined, isLoading: false }),
}));

import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { EMPTY_FILTERS } from './usage-query-inputs';

(globalThis as { React?: typeof React }).React = React;

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

function renderPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
): void {
  mockQueryOptionsCalls.length = 0;
  renderToStaticMarkup(
    React.createElement(FilterGeneratorPopover, {
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationIds: null,
      dateRange,
      personalScope: 'personal-only',
      canFilterByUser: true,
      accountFilter: 'all',
      viewAs: 'org-wide',
      activeFilters: EMPTY_FILTERS,
      onAdd: () => {},
      costSource: 'cost',
      ...overrides,
    })
  );
}

describe('FilterGeneratorPopover breakdown query scoping', () => {
  it.each([
    ['all', undefined],
    ['people', 'people'],
    ['bots', 'bots'],
  ] as const)('maps accountFilter %s to accountType %s', (accountFilter, expected) => {
    renderPopover({ accountFilter });

    expect(mockQueryOptionsCalls).toHaveLength(1);
    const call = mockQueryOptionsCalls[0];
    expect(call.enabled).toBe(false);
    expect(call.input?.accountType).toBe(expected);
  });

  it('scopes single-org suggestions to the organization when no multi-org ids are supplied', () => {
    renderPopover({
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationIds: null,
      accountFilter: 'people',
    });

    expect(mockQueryOptionsCalls[0].input).toMatchObject({
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationIds: undefined,
      accountType: 'people',
    });
  });

  it('omits organizationId when multi-org organizationIds are supplied', () => {
    renderPopover({
      organizationId: '00000000-0000-4000-8000-000000000001',
      organizationIds: [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ],
      accountFilter: 'bots',
    });

    expect(mockQueryOptionsCalls[0].input).toMatchObject({
      organizationId: undefined,
      organizationIds: [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ],
      accountType: 'bots',
    });
  });
});
