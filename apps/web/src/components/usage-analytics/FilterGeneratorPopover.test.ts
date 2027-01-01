import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';

type BreakdownQueryInput = Record<string, unknown>;
type QueryOptionsCall = {
  enabled?: boolean;
  input?: BreakdownQueryInput;
  queryKey?: unknown;
  staleTime?: number;
  retry?: unknown;
};

const mockQueryOptionsCalls: QueryOptionsCall[] = [];
let mockBreakdownData: { breakdown?: { key: string; label?: string }[] } | undefined;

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
  useQuery: (options: {
    enabled?: boolean;
    input?: BreakdownQueryInput;
    queryKey?: unknown;
    staleTime?: number;
    retry?: unknown;
  }) => {
    mockQueryOptionsCalls.push({
      enabled: options.enabled,
      input: options.input,
      queryKey: options.queryKey,
      staleTime: options.staleTime,
      retry: options.retry,
    });
    return { data: mockBreakdownData, isLoading: false };
  },
}));

jest.mock('./hooks', () => {
  const actual = jest.requireActual('./hooks');
  return {
    ...actual,
    useResolveOrgUsers: jest.fn(() => ({ data: undefined, isLoading: false })),
  };
});

jest.mock('lucide-react', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Icon = ({ className }: { className?: string }) =>
    mockReact.createElement('span', { 'data-icon': '', className });
  return { Check: Icon, Plus: Icon };
});

jest.mock('@/components/ui/popover', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const PopoverContext = mockReact.createContext<{
    open: boolean;
    setOpen: (open: boolean) => void;
  }>({ open: false, setOpen: () => {} });
  const Popover = ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    children?: React.ReactNode;
  }) =>
    mockReact.createElement(
      PopoverContext.Provider,
      { value: { open, setOpen: onOpenChange } },
      children
    );
  const PopoverTrigger = ({ children }: { children?: React.ReactNode }) => {
    const context = mockReact.useContext(PopoverContext);
    if (!mockReact.isValidElement<{ onClick?: () => void }>(children)) return children;
    return mockReact.cloneElement(children, {
      onClick: () => {
        children.props.onClick?.();
        context.setOpen(!context.open);
      },
    });
  };
  const PopoverContent = ({ children }: { children?: React.ReactNode }) => {
    const context = mockReact.useContext(PopoverContext);
    return context.open
      ? mockReact.createElement('div', { 'data-testid': 'popover-content' }, children)
      : null;
  };
  return { Popover, PopoverTrigger, PopoverContent };
});

jest.mock('@/components/ui/select', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const SelectContext = mockReact.createContext<{
    value: string;
    onValueChange: (value: string) => void;
  }>({ value: '', onValueChange: () => {} });
  const Select = ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    children?: React.ReactNode;
  }) =>
    mockReact.createElement(SelectContext.Provider, { value: { value, onValueChange } }, children);
  const SelectTrigger = ({ id, children }: { id?: string; children?: React.ReactNode }) =>
    mockReact.createElement('span', { id }, children);
  const SelectValue = () => {
    const context = mockReact.useContext(SelectContext);
    return mockReact.createElement('span', { 'data-select-value': context.value }, context.value);
  };
  const SelectContent = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  const SelectItem = ({ value, children }: { value: string; children?: React.ReactNode }) => {
    const context = mockReact.useContext(SelectContext);
    return mockReact.createElement(
      'button',
      {
        type: 'button',
        'data-select-option': value,
        onClick: () => context.onValueChange(value),
      },
      children
    );
  };
  return { Select, SelectTrigger, SelectValue, SelectContent, SelectItem };
});

jest.mock('@/components/ui/command', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Container = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  const CommandInput = ({ placeholder }: { placeholder?: string }) =>
    mockReact.createElement('input', { placeholder, readOnly: true });
  const CommandItem = ({
    value,
    disabled,
    onSelect,
    children,
  }: {
    value: string;
    disabled?: boolean;
    onSelect?: () => void;
    children?: React.ReactNode;
  }) =>
    mockReact.createElement(
      'button',
      {
        type: 'button',
        'data-command-item': value,
        'data-disabled': String(Boolean(disabled)),
        disabled,
        onClick: disabled ? undefined : onSelect,
      },
      children
    );
  return {
    Command: Container,
    CommandInput,
    CommandList: Container,
    CommandEmpty: Container,
    CommandGroup: Container,
    CommandItem,
  };
});

import { BreakdownInputSchema, MAX_BREAKDOWN_LIMIT } from '@/routers/usage-analytics-schemas';
import { FilterGeneratorPopover } from './FilterGeneratorPopover';
import { dimensionOptionsFor } from './control-derivations';
import { shouldRetryUsageQuery } from './hooks';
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
  renderToStaticMarkup(createElement(FilterGeneratorPopover, popoverProps(overrides)));
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule | undefined;
  const candidates = [
    'linkedom',
    '../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom',
    '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom',
  ];
  for (const candidate of candidates) {
    try {
      linkedom = requireFromHere(candidate) as LinkedomModule;
      break;
    } catch {
      // Try the next resolution path.
    }
  }
  if (!linkedom) throw new Error('linkedom root missing');

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as unknown as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = {
  container: HTMLElement;
  root?: Root;
  cleanup: () => void;
};

let mounted: Mounted | undefined;

async function flush() {
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function mountPopover(
  overrides: Partial<React.ComponentProps<typeof FilterGeneratorPopover>> = {}
) {
  mockQueryOptionsCalls.length = 0;
  const dom = installDom();
  const entry: Mounted = {
    container: dom.container,
    cleanup: () => {
      if (entry.root) act(() => entry.root?.unmount());
      dom.cleanup();
    },
  };
  mounted = entry;
  act(() => {
    entry.root = createRoot(dom.container);
    entry.root.render(createElement(FilterGeneratorPopover, popoverProps(overrides)));
  });
  await flush();
  return entry;
}

async function click(container: HTMLElement, selector: string) {
  const element = container.querySelector(selector);
  if (!element) throw new Error(`missing element ${selector}`);
  await act(async () => {
    element.dispatchEvent(new Event('click', { bubbles: true }));
  });
  await flush();
}

async function openPopover(container: HTMLElement) {
  const trigger = Array.from(container.querySelectorAll('button')).find(
    button => (button.textContent ?? '').trim() === 'Add filter'
  );
  if (!trigger) throw new Error('missing Add filter trigger');
  await act(async () => {
    trigger.dispatchEvent(new Event('click', { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  mockBreakdownData = undefined;
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
});

describe('FilterGeneratorPopover breakdown query scoping', () => {
  it('uses the shared cache options and retry policy', () => {
    renderPopover();

    const call = mockQueryOptionsCalls[0];
    expect(call.staleTime).toBe(5 * 60 * 1000);
    expect(call.retry).toBe(shouldRetryUsageQuery);
  });

  it('requests the shared breakdown limit and schema enforces it for non-org dimensions', () => {
    renderPopover();

    expect(mockQueryOptionsCalls[0].input?.limit).toBe(MAX_BREAKDOWN_LIMIT);

    const baseInput = {
      startDate: dateRange.startDate,
      endDate: dateRange.endDate,
      granularity: 'day' as const,
      dimension: 'feature' as const,
      metric: 'cost' as const,
    };
    expect(
      BreakdownInputSchema.safeParse({ ...baseInput, limit: MAX_BREAKDOWN_LIMIT }).success
    ).toBe(true);
    expect(
      BreakdownInputSchema.safeParse({ ...baseInput, limit: MAX_BREAKDOWN_LIMIT + 1 }).success
    ).toBe(false);
  });

  it('reuses the same query key across reopens and dimension switches', async () => {
    const { container } = await mountPopover();

    const featureClosedCall = mockQueryOptionsCalls[0];
    expect(featureClosedCall.enabled).toBe(false);
    expect(featureClosedCall.input?.dimension).toBe('feature');
    const featureKey = JSON.stringify(featureClosedCall.queryKey);

    await openPopover(container);
    const featureOpenCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(featureOpenCall.enabled).toBe(true);
    expect(JSON.stringify(featureOpenCall.queryKey)).toBe(featureKey);

    await click(container, '[data-select-option="model"]');
    const modelOpenCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(modelOpenCall.enabled).toBe(true);
    expect(modelOpenCall.input?.dimension).toBe('model');
    const modelKey = JSON.stringify(modelOpenCall.queryKey);
    expect(modelKey).not.toBe(featureKey);

    // Close and reopen the popover: the same dimension still uses its key.
    await openPopover(container);
    const modelClosedCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(modelClosedCall.enabled).toBe(false);
    expect(JSON.stringify(modelClosedCall.queryKey)).toBe(modelKey);
    await openPopover(container);
    const modelReopenedCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(modelReopenedCall.enabled).toBe(true);
    expect(JSON.stringify(modelReopenedCall.queryKey)).toBe(modelKey);

    // Switching back to the first dimension reuses its original query key.
    await click(container, '[data-select-option="feature"]');
    const featureReturnCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(featureReturnCall.enabled).toBe(true);
    expect(featureReturnCall.input?.dimension).toBe('feature');
    expect(JSON.stringify(featureReturnCall.queryKey)).toBe(featureKey);
    expect(featureReturnCall.retry).toBe(shouldRetryUsageQuery);
    expect(featureReturnCall.staleTime).toBe(5 * 60 * 1000);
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

describe('dimensionOptionsFor', () => {
  it('reuses precomputed dimension option lists and gates the user dimension', () => {
    const withoutUser = dimensionOptionsFor(false);
    const withUser = dimensionOptionsFor(true);

    expect(dimensionOptionsFor(false)).toBe(withoutUser);
    expect(dimensionOptionsFor(true)).toBe(withUser);
    expect(withoutUser).not.toContain('user');
    expect(withUser).toContain('user');
  });
});

describe('FilterGeneratorPopover inferenceProvider interactions', () => {
  it.each([true, false])(
    'offers the migrated Provider field option when canFilterByUser is %s',
    async canFilterByUser => {
      const { container } = await mountPopover({ canFilterByUser });
      await openPopover(container);

      const options = Array.from(container.querySelectorAll('[data-select-option]'));
      const values = options.map(option => option.getAttribute('data-select-option'));
      expect(values).toContain('inferenceProvider');
      expect(values).not.toContain('provider');
      expect(
        options.find(option => option.getAttribute('data-select-option') === 'inferenceProvider')
          ?.textContent
      ).toBe('Provider');
    }
  );

  it('queries inferenceProvider suggestions with labels and omits empty keys', async () => {
    mockBreakdownData = {
      breakdown: [{ key: 'openai' }, { key: '' }, { key: 'anthropic' }],
    };
    const labelForDimensionValue = jest.fn((dimension: string, value: string) =>
      dimension === 'inferenceProvider' && value === 'openai' ? 'OpenAI' : value
    );
    const { container } = await mountPopover({ labelForDimensionValue });

    await openPopover(container);
    await click(container, '[data-select-option="inferenceProvider"]');

    const latestCall = mockQueryOptionsCalls[mockQueryOptionsCalls.length - 1];
    expect(latestCall.enabled).toBe(true);
    expect(latestCall.input?.dimension).toBe('inferenceProvider');
    expect(container.querySelector('input')?.getAttribute('placeholder')).toBe('Search provider…');

    const suggestions = Array.from(container.querySelectorAll('[data-command-item]'));
    expect(suggestions.map(item => item.getAttribute('data-command-item'))).toEqual([
      'openai OpenAI',
      'anthropic anthropic',
    ]);
    expect(suggestions.map(item => item.textContent)).toEqual(['OpenAI', 'anthropic']);
    expect(labelForDimensionValue).toHaveBeenCalledWith('inferenceProvider', 'openai');
    expect(labelForDimensionValue).toHaveBeenCalledWith('inferenceProvider', 'anthropic');
  });

  it('uses user labels from the breakdown response without resolving org users again', async () => {
    const hooks = jest.requireMock('./hooks') as { useResolveOrgUsers: jest.Mock };
    hooks.useResolveOrgUsers.mockClear();
    mockBreakdownData = {
      breakdown: [
        { key: '00000000-0000-4000-8000-000000000003', label: 'person@example.test' },
        {
          key: '00000000-0000-4000-8000-000000000004',
          label: '00000000-0000-4000-8000-000000000004',
        },
      ],
    };
    const labelForDimensionValue = jest.fn(
      (_dimension: string, value: string) => `fallback:${value}`
    );
    const { container } = await mountPopover({ labelForDimensionValue });

    await openPopover(container);
    await click(container, '[data-select-option="user"]');

    const suggestions = Array.from(container.querySelectorAll('[data-command-item]'));
    expect(suggestions.map(item => item.getAttribute('data-command-item'))).toEqual([
      '00000000-0000-4000-8000-000000000003 person@example.test',
      '00000000-0000-4000-8000-000000000004 fallback:00000000-0000-4000-8000-000000000004',
    ]);
    expect(suggestions.map(item => item.textContent)).toEqual([
      'person@example.test',
      'fallback:00000000-0000-4000-8000-000000000004',
    ]);
    expect(hooks.useResolveOrgUsers).not.toHaveBeenCalled();
  });

  it('adds the raw provider key in both include and exclude directions', async () => {
    mockBreakdownData = { breakdown: [{ key: 'openai' }] };
    const onAdd = jest.fn();
    const { container } = await mountPopover({ onAdd });

    await openPopover(container);
    await click(container, '[data-select-option="inferenceProvider"]');
    await click(container, '[data-command-item="openai openai"]');

    expect(onAdd).toHaveBeenCalledWith('inferenceProvider', 'include', 'openai');

    const excludeButton = Array.from(container.querySelectorAll('button')).find(
      button => (button.textContent ?? '').trim() === 'Exclude'
    );
    if (!excludeButton) throw new Error('missing Exclude button');
    await act(async () => {
      excludeButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    await click(container, '[data-command-item="openai openai"]');
    expect(onAdd).toHaveBeenCalledWith('inferenceProvider', 'exclude', 'openai');
  });

  it('disables active providers only in their matching direction', async () => {
    mockBreakdownData = {
      breakdown: [{ key: 'openai' }, { key: 'anthropic' }, { key: 'google' }],
    };
    const onAdd = jest.fn();
    const activeFilters = {
      ...EMPTY_FILTERS,
      inferenceProviders: ['openai'],
      excludedInferenceProviders: ['anthropic'],
    };
    const { container } = await mountPopover({ activeFilters, onAdd });

    await openPopover(container);
    await click(container, '[data-select-option="inferenceProvider"]');

    const findItem = (key: string) => {
      const item = Array.from(container.querySelectorAll('[data-command-item]')).find(
        candidate => candidate.getAttribute('data-command-item') === `${key} ${key}`
      );
      if (!item) throw new Error(`missing suggestion ${key}`);
      return item;
    };
    const checkClass = (key: string) =>
      findItem(key).querySelector('[data-icon]')?.getAttribute('class') ?? '';

    expect(findItem('openai').getAttribute('data-disabled')).toBe('true');
    expect(findItem('anthropic').getAttribute('data-disabled')).toBe('false');
    expect(findItem('google').getAttribute('data-disabled')).toBe('false');
    expect(checkClass('openai')).toContain('opacity-100');
    expect(checkClass('anthropic')).toContain('opacity-0');

    await click(container, '[data-command-item="openai openai"]');
    expect(onAdd).not.toHaveBeenCalled();
    await click(container, '[data-command-item="anthropic anthropic"]');
    expect(onAdd).toHaveBeenCalledWith('inferenceProvider', 'include', 'anthropic');

    onAdd.mockClear();
    const excludeButton = Array.from(container.querySelectorAll('button')).find(
      button => (button.textContent ?? '').trim() === 'Exclude'
    );
    if (!excludeButton) throw new Error('missing Exclude button');
    await act(async () => {
      excludeButton.dispatchEvent(new Event('click', { bubbles: true }));
    });
    await flush();

    expect(findItem('anthropic').getAttribute('data-disabled')).toBe('true');
    expect(findItem('openai').getAttribute('data-disabled')).toBe('false');
    expect(checkClass('anthropic')).toContain('opacity-100');
    expect(checkClass('openai')).toContain('opacity-0');

    await click(container, '[data-command-item="anthropic anthropic"]');
    expect(onAdd).not.toHaveBeenCalled();
    await click(container, '[data-command-item="openai openai"]');
    expect(onAdd).toHaveBeenCalledWith('inferenceProvider', 'exclude', 'openai');
  });
});

describe('FilterGeneratorPopover field label accessibility', () => {
  it('associates the Field label with the dimension select trigger', async () => {
    const { container } = await mountPopover();
    await openPopover(container);

    const label = Array.from(container.querySelectorAll('label')).find(
      candidate => candidate.textContent?.trim() === 'Field'
    );
    expect(label).toBeDefined();
    const triggerId = label?.getAttribute('for');
    expect(triggerId).toBeTruthy();
    expect(Array.from(container.querySelectorAll('[id]')).some(el => el.id === triggerId)).toBe(
      true
    );
  });
});
