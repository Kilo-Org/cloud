import React from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRequire } from 'node:module';

type BreakdownQueryInput = Record<string, unknown>;
type QueryOptionsCall = {
  enabled?: boolean;
  staleTime?: number;
  retry?: unknown;
  input?: BreakdownQueryInput;
};
type TrpcOptionsCall = Record<string, unknown> | undefined;
type ResolveCall = {
  organizationIds: string[];
  userIds: string[] | undefined;
  options?: { enabled?: boolean };
};

const mockQueryOptionsCalls: QueryOptionsCall[] = [];
const mockTrpcOptionsCalls: TrpcOptionsCall[] = [];
const mockResolveCalls: ResolveCall[] = [];
let mockBreakdown:
  | {
      breakdown: { key: string; label: string; value: number; percentage: number }[];
      totalValue: number;
      effectiveGranularity: string;
    }
  | undefined;
let mockResolvedUsers: { id: string; name: string | null; email: string | null }[] = [];

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    usageAnalytics: {
      getBreakdown: {
        queryOptions: (input: BreakdownQueryInput, trpcOptions: TrpcOptionsCall) => {
          mockTrpcOptionsCalls.push(trpcOptions);
          return {
            queryKey: ['usageAnalytics.getBreakdown', input],
            input,
            trpcOptions,
          };
        },
      },
    },
  }),
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: QueryOptionsCall) => {
    mockQueryOptionsCalls.push(options);
    return { data: mockBreakdown, isLoading: false };
  },
}));

jest.mock('./hooks', () => {
  const actual = jest.requireActual('./hooks');
  return {
    ...actual,
    useResolveOrgUsers: (
      organizationIds: string[],
      userIds: string[] | undefined,
      options?: { enabled?: boolean }
    ) => {
      mockResolveCalls.push({ organizationIds, userIds, options });
      return { data: { users: mockResolvedUsers }, isLoading: false };
    },
  };
});

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual('react');
  return {
    Button: ({ children, ...props }: React.ComponentProps<'button'>) =>
      react.createElement('button', props, children),
  };
});

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual('react');
  return {
    Popover: ({
      open,
      onOpenChange,
      children,
    }: {
      open: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: React.ReactNode;
    }) =>
      react.createElement(
        'div',
        null,
        react.createElement('button', {
          'data-toggle-open': 'true',
          onClick: () => onOpenChange?.(!open),
        }),
        children
      ),
    PopoverContent: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', { 'data-popover-content': 'true' }, children),
    PopoverTrigger: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
  };
});

jest.mock('@/components/ui/select', () => {
  const react = jest.requireActual('react');
  return {
    Select: ({ onValueChange }: { onValueChange?: (value: string) => void }) =>
      react.createElement('button', {
        'data-set-user': 'true',
        onClick: () => onValueChange?.('user'),
      }),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    SelectItem: () => null,
    SelectTrigger: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    SelectValue: () => null,
  };
});

jest.mock('@/components/ui/command', () => {
  const react = jest.requireActual('react');
  return {
    Command: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandEmpty: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandGroup: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandInput: () => null,
    CommandItem: ({
      children,
      onSelect,
      disabled,
    }: {
      children?: React.ReactNode;
      onSelect?: () => void;
      disabled?: boolean;
    }) => react.createElement('button', { onClick: onSelect, disabled }, children),
    CommandList: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
  };
});

import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { shouldRetryUsageQuery, USAGE_STALE_TIME_MS } from './hooks';
import { EMPTY_FILTERS } from './usage-query-inputs';

(globalThis as { React?: typeof React }).React = React;

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

function popoverElement(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
) {
  return React.createElement(FilterGeneratorPopover, {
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
  });
}

function renderPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
): void {
  mockQueryOptionsCalls.length = 0;
  mockTrpcOptionsCalls.length = 0;
  mockResolveCalls.length = 0;
  renderToStaticMarkup(popoverElement(overrides));
}

async function mountPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
) {
  mockQueryOptionsCalls.length = 0;
  mockTrpcOptionsCalls.length = 0;
  mockResolveCalls.length = 0;
  const { parseHTML } = createRequire(__filename)('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  );
  Object.assign(globalThis, globals);
  const element = document.getElementById('root');
  if (!element) throw new Error('Test root missing');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(element);
  act(() => {
    root.render(popoverElement(overrides));
  });
  return {
    container: element,
    click: async (selector: string) => {
      const target = element.querySelector(selector);
      if (!target) throw new Error(`Missing ${selector}`);
      act(() => {
        target.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
    },
    cleanup: () => {
      act(() => root.unmount());
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function lastResolveCall(): ResolveCall {
  const call = mockResolveCalls.at(-1);
  if (!call) throw new Error('useResolveOrgUsers was not called');
  return call;
}

beforeEach(() => {
  mockBreakdown = undefined;
  mockResolvedUsers = [];
});

describe('FilterGeneratorPopover breakdown query', () => {
  it('aligns getBreakdown with the shared staleTime, retry, and skipBatch settings', () => {
    renderPopover();

    expect(mockQueryOptionsCalls).toHaveLength(1);
    const call = mockQueryOptionsCalls[0];
    expect(call.enabled).toBe(false);
    expect(call.staleTime).toBe(USAGE_STALE_TIME_MS);
    expect(call.retry).toBe(shouldRetryUsageQuery);
    expect(mockTrpcOptionsCalls[0]).toEqual({ trpc: { context: { skipBatch: true } } });
  });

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

describe('FilterGeneratorPopover user suggestion resolution', () => {
  it('gates resolution on open and unresolved ids and prefers server labels', async () => {
    mockBreakdown = {
      breakdown: [
        { key: 'server-user', label: 'server@example.test', value: 10, percentage: 50 },
        { key: 'unresolved-user', label: 'unresolved-user', value: 10, percentage: 50 },
      ],
      totalValue: 20,
      effectiveGranularity: 'day',
    };
    mockResolvedUsers = [
      { id: 'unresolved-user', name: 'Unresolved', email: 'unresolved@example.test' },
    ];
    const mounted = await mountPopover();
    try {
      await mounted.click('[data-set-user="true"]');

      // The popover is still closed: even with an unresolved id, no lookup is enabled.
      expect(lastResolveCall().userIds).toEqual(['unresolved-user']);
      expect(lastResolveCall().options).toEqual({ enabled: false });

      await mounted.click('[data-toggle-open="true"]');

      expect(lastResolveCall().userIds).toEqual(['unresolved-user']);
      expect(lastResolveCall().options).toEqual({ enabled: true });
      expect(mounted.container.textContent).toContain('server@example.test');
      expect(mounted.container.textContent).toContain('unresolved@example.test');

      await mounted.click('[data-toggle-open="true"]');

      expect(lastResolveCall().options).toEqual({ enabled: false });
    } finally {
      mounted.cleanup();
    }
  });

  it('skips resolution when every suggestion has a server label', async () => {
    mockBreakdown = {
      breakdown: [{ key: 'server-user', label: 'server@example.test', value: 10, percentage: 100 }],
      totalValue: 10,
      effectiveGranularity: 'day',
    };
    const mounted = await mountPopover();
    try {
      await mounted.click('[data-set-user="true"]');
      await mounted.click('[data-toggle-open="true"]');

      expect(lastResolveCall().userIds).toEqual([]);
      expect(lastResolveCall().options).toEqual({ enabled: false });
    } finally {
      mounted.cleanup();
    }
  });
});
