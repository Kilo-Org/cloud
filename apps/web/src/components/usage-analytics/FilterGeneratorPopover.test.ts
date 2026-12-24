import React, { act } from 'react';
import { createRequire } from 'node:module';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

type BreakdownQueryInput = Record<string, unknown>;
type QueryOptionsCall = {
  enabled?: boolean;
  input?: BreakdownQueryInput;
};
type BreakdownData = {
  breakdown: Array<{ key: string; label: string; value: number; percentage: number }>;
};

const mockQueryOptionsCalls: QueryOptionsCall[] = [];
const mockBreakdownByDimension: Record<string, BreakdownData> = {};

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
    const dimension = options.input?.dimension;
    return {
      data: typeof dimension === 'string' ? mockBreakdownByDimension[dimension] : undefined,
      isLoading: false,
    };
  },
}));

jest.mock('@/components/ui/popover', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement(mockReact.Fragment, null, children);
  return {
    Popover: PassThrough,
    PopoverTrigger: PassThrough,
    PopoverContent: PassThrough,
  };
});

jest.mock('@/components/ui/select', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  return {
    Select: ({
      children,
      onValueChange,
    }: {
      children?: React.ReactNode;
      onValueChange?: (value: string) => void;
    }) =>
      mockReact.createElement(
        'div',
        null,
        children,
        mockReact.createElement('button', {
          type: 'button',
          'data-select-user': 'true',
          onClick: () => onValueChange?.('user'),
        })
      ),
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('div', null, children),
    SelectItem: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('span', null, children),
    SelectTrigger: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('div', null, children),
    SelectValue: () => null,
  };
});

jest.mock('@/components/ui/command', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Container = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Command: Container,
    CommandInput: () => null,
    CommandEmpty: Container,
    CommandGroup: Container,
    CommandList: Container,
    CommandItem: ({ children, value }: { children?: React.ReactNode; value?: string }) =>
      mockReact.createElement('div', { 'data-command-item': value }, children),
  };
});

import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { EMPTY_FILTERS } from './usage-query-inputs';

(globalThis as { React?: typeof React }).React = React;

const dateRange = {
  startDate: '2026-01-01T00:00:00.000Z',
  endDate: '2026-01-31T00:00:00.000Z',
};

function popoverProps(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
): React.ComponentProps<typeof FilterGeneratorPopover> {
  return {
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
  };
}

function renderPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
): void {
  mockQueryOptionsCalls.length = 0;
  renderToStaticMarkup(React.createElement(FilterGeneratorPopover, popoverProps(overrides)));
}

function installDom() {
  const requireFromHere = createRequire(__filename);
  type LinkedomModule = {
    parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
  };
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
    linkedom = requireFromNext('linkedom') as LinkedomModule;
  }
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    getComputedStyle: () => ({ animationName: 'none', display: 'block' }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    },
    cancelAnimationFrame: () => undefined,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('FilterGeneratorPopover test root missing');
  return {
    container,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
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

describe('FilterGeneratorPopover user suggestions', () => {
  let container: Element;
  let cleanupDom: () => void;
  let root: Root;

  beforeEach(async () => {
    delete mockBreakdownByDimension.feature;
    delete mockBreakdownByDimension.user;
    mockBreakdownByDimension.feature = {
      breakdown: [{ key: 'cli', label: 'cli', value: 4, percentage: 100 }],
    };
    mockBreakdownByDimension.user = {
      breakdown: [
        {
          key: '00000000-0000-4000-8000-000000000010',
          label: 'ada@example.test',
          value: 3,
          percentage: 75,
        },
        {
          key: '00000000-0000-4000-8000-000000000011',
          label: '00000000-0000-4000-8000-000000000011',
          value: 1,
          percentage: 25,
        },
      ],
    };
    const dom = installDom();
    container = dom.container;
    cleanupDom = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root.render(
        React.createElement(
          FilterGeneratorPopover,
          popoverProps({
            labelForDimensionValue: (dimension, value) =>
              dimension === 'feature' ? 'CLI' : `fallback:${value}`,
          })
        )
      );
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    cleanupDom();
    delete mockBreakdownByDimension.feature;
    delete mockBreakdownByDimension.user;
  });

  it('uses breakdown labels for user suggestions and falls back for unresolved keys', async () => {
    expect(container.textContent).toContain('CLI');

    const selectUser = container.querySelector('[data-select-user]');
    if (!selectUser) throw new Error('select user control missing');
    await act(async () => {
      (selectUser as HTMLElement).click();
    });

    expect(container.textContent).toContain('ada@example.test');
    expect(container.textContent).toContain('fallback:00000000-0000-4000-8000-000000000011');
    expect(container.textContent).not.toContain('fallback:00000000-0000-4000-8000-000000000010');
  });
});
