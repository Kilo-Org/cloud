/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- Jest node-environment mocks must be registered before loading the component. */
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type * as FilterGeneratorPopoverModule from './FilterGeneratorPopover';
import { EMPTY_FILTERS } from './usage-query-inputs';

type BreakdownData = {
  breakdown: { key: string; label: string; value: number; percentage: number }[];
  totalValue: number;
  effectiveGranularity: 'day';
};

let mockBreakdown: BreakdownData | undefined;
const mockResolveOrgUsers = jest.fn();
let mockLabelForDimensionValue: (dimension: string, value: string) => string;
type OnAdd = (dimension: string, direction: string, value: string) => void;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: mockBreakdown, isLoading: false }),
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    usageAnalytics: {
      getBreakdown: {
        queryOptions: (input: unknown) => ({ queryKey: ['breakdown', input] }),
      },
    },
  }),
}));

jest.mock('./hooks', () => ({
  useResolveOrgUsers: (...args: unknown[]) => {
    mockResolveOrgUsers(...args);
    return { data: { users: [] }, isLoading: true };
  },
}));

jest.mock('@/components/ui/button', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Button: ({
      children,
      onClick,
      ...props
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
    }) => react.createElement('button', { type: 'button', onClick, ...props }, children),
  };
});

jest.mock('@/components/ui/popover', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Popover: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    PopoverTrigger: ({ children }: { children?: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    PopoverContent: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', { 'data-popover-content': '' }, children),
  };
});

jest.mock('@/components/ui/command', () => {
  const react = jest.requireActual<typeof React>('react');
  return {
    Command: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandInput: ({ placeholder }: { placeholder?: string }) =>
      react.createElement('input', { placeholder }),
    CommandList: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandGroup: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandEmpty: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    CommandItem: ({
      children,
      value,
      disabled,
      onSelect,
    }: {
      children?: React.ReactNode;
      value: string;
      disabled?: boolean;
      onSelect?: () => void;
    }) =>
      react.createElement(
        'div',
        {
          role: 'option',
          'data-value': value,
          'aria-disabled': disabled ? 'true' : undefined,
          onClick: () => {
            if (!disabled) onSelect?.();
          },
        },
        children
      ),
  };
});

jest.mock('@/components/ui/select', () => {
  const react = jest.requireActual<typeof React>('react');
  type SelectContextValue = ((value: string) => void) | undefined;
  const SelectContext = react.createContext<SelectContextValue>(undefined);
  return {
    Select: ({
      onValueChange,
      children,
    }: {
      onValueChange: (value: string) => void;
      children?: React.ReactNode;
    }) =>
      react.createElement(
        SelectContext.Provider,
        { value: onValueChange },
        react.createElement('div', null, children)
      ),
    SelectTrigger: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('span', null, children),
    SelectValue: () => null,
    SelectContent: ({ children }: { children?: React.ReactNode }) =>
      react.createElement('div', null, children),
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => {
      const onValueChange = react.useContext(SelectContext);
      return react.createElement(
        'button',
        {
          type: 'button',
          'data-select-item': value,
          onClick: () => onValueChange?.(value),
        },
        children
      );
    },
  };
});

const { FilterGeneratorPopover } =
  require('./FilterGeneratorPopover') as typeof FilterGeneratorPopoverModule;

(globalThis as { React?: typeof React }).React = React;

const { parseHTML } = createRequire(__filename)('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const baseProps = {
  organizationId: 'org-1',
  organizationIds: null,
  dateRange: { startDate: '2026-12-11', endDate: '2026-12-18' },
  personalScope: 'personal-only' as const,
  canFilterByUser: true,
  viewAs: 'org-wide' as const,
  activeFilters: EMPTY_FILTERS,
  onAdd: jest.fn<OnAdd>(),
  costSource: 'cost' as const,
};

function buildBreakdown(items: { key: string; label: string }[]): BreakdownData {
  const totalValue = items.reduce((sum, _item, index) => sum + (items.length - index), 0);
  return {
    breakdown: items.map((item, index) => ({
      ...item,
      value: items.length - index,
      percentage: totalValue > 0 ? ((items.length - index) / totalValue) * 100 : 0,
    })),
    totalValue,
    effectiveGranularity: 'day',
  };
}

describe('FilterGeneratorPopover', () => {
  let root: Root;
  let document: Document;
  let onAdd: OnAdd;

  beforeEach(async () => {
    mockBreakdown = undefined;
    mockResolveOrgUsers.mockReset();
    mockLabelForDimensionValue = (_dimension, value) => value;
    onAdd = jest.fn<OnAdd>();
    const { window, document: parsedDocument } = parseHTML(
      '<html><body><div id="root"></div></body></html>'
    );
    document = parsedDocument;
    Object.assign(globalThis, {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(element);
  });

  afterEach(() => {
    act(() => root?.unmount());
  });

  function render(): void {
    act(() => {
      root.render(
        createElement(FilterGeneratorPopover, {
          ...baseProps,
          onAdd,
          labelForDimensionValue: mockLabelForDimensionValue,
        })
      );
    });
  }

  function chooseDimension(dimension: string): void {
    const item = document.querySelector<HTMLElement>(`[data-select-item="${dimension}"]`);
    if (!item) throw new Error(`Dimension option ${dimension} missing`);
    act(() => {
      item.click();
    });
  }

  function options(): HTMLElement[] {
    return Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'));
  }

  test('renders server-resolved user labels without calling resolveOrgUsers', () => {
    mockBreakdown = buildBreakdown([
      { key: 'user-1', label: 'Ada Lovelace' },
      { key: 'user-2', label: '' },
      { key: 'user-3', label: 'user-3' },
    ]);
    mockLabelForDimensionValue = (_dimension, value) =>
      value === 'user-2' ? 'Fallback User 2' : value;

    render();
    chooseDimension('user');

    expect(mockResolveOrgUsers).not.toHaveBeenCalled();
    const labels = options().map(option => option.textContent?.trim());
    expect(labels).toEqual(['Ada Lovelace', 'Fallback User 2', 'user-3']);

    act(() => {
      options()[0].click();
    });
    expect(onAdd).toHaveBeenCalledWith('user', 'include', 'user-1');
  });

  test('formats non-user dimensions with labelForDimensionValue without resolving users', () => {
    mockBreakdown = buildBreakdown([{ key: 'chat', label: 'chat' }]);
    mockLabelForDimensionValue = (_dimension, value) => `Label:${value}`;

    render();

    expect(mockResolveOrgUsers).not.toHaveBeenCalled();
    expect(options().map(option => option.textContent?.trim())).toEqual(['Label:chat']);
    expect(options()[0].getAttribute('data-value')).toBe('chat Label:chat');

    act(() => {
      options()[0].click();
    });
    expect(onAdd).toHaveBeenCalledWith('feature', 'include', 'chat');
  });

  test('keeps active user suggestions disabled and passes the canonical key', () => {
    mockBreakdown = buildBreakdown([
      { key: 'user-1', label: 'Ada Lovelace' },
      { key: 'user-2', label: 'Grace Hopper' },
    ]);
    mockLabelForDimensionValue = (_dimension, value) => value;

    act(() => {
      root.render(
        createElement(FilterGeneratorPopover, {
          ...baseProps,
          activeFilters: { ...EMPTY_FILTERS, userIds: ['user-2'] },
          onAdd,
          labelForDimensionValue: mockLabelForDimensionValue,
        })
      );
    });
    chooseDimension('user');

    const disabled = options().find(option => option.textContent?.trim() === 'Grace Hopper');
    expect(disabled?.getAttribute('aria-disabled')).toBe('true');
    act(() => {
      disabled?.click();
    });
    expect(onAdd).not.toHaveBeenCalled();

    const enabled = options().find(option => option.textContent?.trim() === 'Ada Lovelace');
    act(() => {
      enabled?.click();
    });
    expect(onAdd).toHaveBeenCalledWith('user', 'include', 'user-1');
  });
});
