/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
import type * as ReactModule from 'react';
import type * as ReactDomServerModule from 'react-dom/server';
import type * as FilterGeneratorPopoverModule from './FilterGeneratorPopover';
import type * as UsageQueryInputsModule from './usage-query-inputs';

type BreakdownQueryInput = Record<string, unknown>;
type QueryOptionsCall = {
  enabled?: boolean;
  input?: BreakdownQueryInput;
};

type BreakdownData = {
  breakdown: { key: string; label: string; value: number; percentage: number }[];
  totalValue: number;
  effectiveGranularity: string;
};

const firstUserId = '00000000-0000-4000-8000-000000000011';
const secondUserId = '00000000-0000-4000-8000-000000000012';
const mockQueryOptionsCalls: QueryOptionsCall[] = [];
const mockResolveOrgUsers = jest.fn(() => ({ data: undefined, isLoading: false }));
let mockState = {
  open: false,
  dimension: 'feature',
  direction: 'include',
};
let mockBreakdownData: BreakdownData | undefined;
let mockIsLoading = false;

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
    return { data: mockBreakdownData, isLoading: mockIsLoading };
  },
}));

jest.mock('./hooks', () => ({
  useResolveOrgUsers: mockResolveOrgUsers,
}));

jest.mock('react', () => {
  const actual = jest.requireActual('react') as typeof ReactModule;
  return {
    ...actual,
    useState: (initial: unknown) => {
      if (initial === false) return [mockState.open, () => {}];
      if (initial === 'feature') return [mockState.dimension, () => {}];
      if (initial === 'include') return [mockState.direction, () => {}];
      return [initial, () => {}];
    },
  };
});

function mockBlockModule(): { Block: (props: { children?: unknown }) => unknown } {
  const react = jest.requireActual('react') as typeof ReactModule;
  const Block = ({ children }: { children?: unknown }) =>
    react.createElement('div', null, children as ReactModule.ReactNode);
  return { Block };
}

jest.mock('@/components/ui/popover', () => {
  const { Block } = mockBlockModule();
  return { Popover: Block, PopoverTrigger: Block, PopoverContent: Block };
});

jest.mock('@/components/ui/select', () => {
  const { Block } = mockBlockModule();
  return {
    Select: Block,
    SelectContent: Block,
    SelectItem: Block,
    SelectTrigger: Block,
    SelectValue: Block,
  };
});

jest.mock('@/components/ui/command', () => {
  const { Block } = mockBlockModule();
  const react = jest.requireActual('react') as typeof ReactModule;
  const CommandItem = ({
    children,
    value,
    disabled,
  }: {
    children?: ReactModule.ReactNode;
    value?: string;
    disabled?: boolean;
  }) =>
    react.createElement(
      'div',
      { 'data-value': value, 'data-disabled': disabled ? 'true' : 'false' },
      children
    );
  const CommandInput = () => null;
  return {
    Command: Block,
    CommandEmpty: Block,
    CommandGroup: Block,
    CommandInput,
    CommandItem,
    CommandList: Block,
  };
});

const React = require('react') as typeof ReactModule;
const { renderToStaticMarkup } = require('react-dom/server') as typeof ReactDomServerModule;
const { FilterGeneratorPopover } =
  require('./FilterGeneratorPopover') as typeof FilterGeneratorPopoverModule;
const { EMPTY_FILTERS } = require('./usage-query-inputs') as typeof UsageQueryInputsModule;

(globalThis as { React?: typeof React }).React = React;

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

beforeEach(() => {
  mockState = { open: false, dimension: 'feature', direction: 'include' };
  mockBreakdownData = undefined;
  mockIsLoading = false;
  mockResolveOrgUsers.mockClear();
});

function renderPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
): string {
  mockQueryOptionsCalls.length = 0;
  return renderToStaticMarkup(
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

describe('FilterGeneratorPopover user labels', () => {
  it('uses server-provided user labels without a second user resolution query', () => {
    mockState = { open: true, dimension: 'user', direction: 'include' };
    mockBreakdownData = {
      breakdown: [
        { key: firstUserId, label: 'Alice Example', value: 10, percentage: 100 },
        { key: secondUserId, label: secondUserId, value: 5, percentage: 50 },
      ],
      totalValue: 15,
      effectiveGranularity: 'day',
    };

    const markup = renderPopover({
      labelForDimensionValue: (_dimension, value) => `cached:${value}`,
      activeFilters: {
        ...EMPTY_FILTERS,
        userIds: [secondUserId],
      },
    });

    expect(mockQueryOptionsCalls).toHaveLength(1);
    expect(mockResolveOrgUsers).not.toHaveBeenCalled();
    expect(markup).toContain('Alice Example');
    expect(markup).not.toContain(`cached:${firstUserId}`);
    expect(markup).toContain(`cached:${secondUserId}`);
    const secondItem = new RegExp(
      `data-value="${secondUserId} cached:${secondUserId}"[^>]*data-disabled="true"`
    );
    expect(markup).toMatch(secondItem);
  });

  it('keeps labelForDimensionValue formatting for non-user dimensions', () => {
    mockState = { open: true, dimension: 'feature', direction: 'include' };
    mockBreakdownData = {
      breakdown: [{ key: 'chat', label: 'Server Label', value: 1, percentage: 100 }],
      totalValue: 1,
      effectiveGranularity: 'day',
    };

    const markup = renderPopover({
      labelForDimensionValue: (dimension, value) => `${dimension}:${value}`,
    });

    expect(markup).toContain('feature:chat');
    expect(markup).not.toContain('Server Label');
  });
});
