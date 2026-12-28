import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  OUTCOME_FILTERS,
  SEVERITY_FILTERS,
  SORT_OPTIONS,
} from '@kilocode/app-shared/security-agent';
import { SecurityFindingsCard } from './SecurityFindingsCard';

Object.assign(globalThis, { React });

jest.mock(
  'lucide-react',
  () =>
    new Proxy(
      {},
      {
        get: (_target, name) =>
          function MockIcon(props: Record<string, unknown>) {
            return React.createElement('span', { ...props, 'data-lucide': String(name) });
          },
      }
    )
);

jest.mock('./RepositoryFilter', () => ({ RepositoryFilter: () => null }));
jest.mock('./SecurityAgentGitHubInstallCta', () => ({
  SecurityAgentGitHubInstallCta: () => null,
}));
jest.mock('./SecurityFindingRow', () => ({ SecurityFindingRow: () => null }));
jest.mock('./SecurityAgentActionBar', () => ({
  SecurityAgentActionBar: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  SecurityAgentActionBarField: ({
    id,
    label,
    children,
  }: {
    id: string;
    label: string;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      'div',
      null,
      React.createElement('span', { id: `${id}-label` }, label),
      children
    ),
}));

jest.mock('@/components/ui/select', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const SelectContext = ReactActual.createContext<{
    onValueChange?: (value: string) => void;
  }>({});

  function Select({
    children,
    onValueChange,
  }: {
    children?: React.ReactNode;
    onValueChange?: (value: string) => void;
  }) {
    const parts = ReactActual.Children.toArray(children) as React.ReactElement<{
      id?: string;
    }>[];
    const trigger = parts.find(part => part.type === SelectTrigger);
    return ReactActual.createElement(
      SelectContext.Provider,
      { value: { onValueChange } },
      ReactActual.createElement('div', { 'data-select-id': trigger?.props.id }, children)
    );
  }

  function SelectTrigger({ children, id }: { children?: React.ReactNode; id?: string }) {
    return ReactActual.createElement('div', { id }, children);
  }

  function SelectContent({ children }: { children?: React.ReactNode }) {
    return ReactActual.createElement('div', null, children);
  }

  function SelectItem({ value, children }: { value: string; children?: React.ReactNode }) {
    const context = ReactActual.useContext(SelectContext);
    return ReactActual.createElement(
      'button',
      {
        type: 'button',
        'data-select-value': value,
        onClick: () => context.onValueChange?.(value),
      },
      children
    );
  }

  return {
    Select,
    SelectTrigger,
    SelectContent,
    SelectItem,
    SelectValue: () => null,
  };
});

const requireFromHere = createRequire(__filename);
const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
const { parseHTML } = requireFromNext('linkedom') as {
  parseHTML: (html: string) => { window: Window & typeof globalThis; document: Document };
};

type CardProps = React.ComponentProps<typeof SecurityFindingsCard>;

function makeProps(overrides: Partial<CardProps> = {}): CardProps {
  return {
    findings: [],
    repositories: [],
    stats: {
      total: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      open: 0,
      fixed: 0,
      ignored: 0,
    },
    totalCount: 0,
    page: 1,
    pageSize: 10,
    onPageChange: jest.fn(),
    onFindingClick: jest.fn(),
    onSync: jest.fn(),
    state: { isSyncing: false, isLoading: false, isEnabled: true, hasIntegration: true },
    filters: {},
    onFiltersChange: jest.fn(),
    onEnableClick: jest.fn(),
    sortBy: 'severity_desc',
    onSortByChange: jest.fn(),
    ...overrides,
  };
}

function optionValues(container: ParentNode, selectId: string): string[] {
  return Array.from(
    container.querySelectorAll(`[data-select-id="${selectId}"] [data-select-value]`)
  ).map(element => element.getAttribute('data-select-value') ?? '');
}

function optionTexts(container: ParentNode, selectId: string): string[] {
  return Array.from(
    container.querySelectorAll(`[data-select-id="${selectId}"] [data-select-value]`)
  ).map(element => element.textContent?.trim() ?? '');
}

describe('SecurityFindingsCard filter contracts', () => {
  let window: Window & typeof globalThis;
  let document: Document;
  let container: HTMLElement;
  let root: ReturnType<typeof createRoot>;
  let previousGlobals: Record<string, unknown>;

  beforeEach(() => {
    const parsed = parseHTML('<html><body><div id="root"></div></body></html>');
    window = parsed.window;
    document = parsed.document;
    container = document.getElementById('root') as HTMLElement;
    const globals = {
      window,
      document,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      requestAnimationFrame: jest.fn(() => 1),
      cancelAnimationFrame: jest.fn(),
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    previousGlobals = Object.fromEntries(
      Object.keys(globals).map(key => [key, Reflect.get(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    for (const [key, value] of Object.entries(previousGlobals)) {
      if (value === undefined) {
        Reflect.deleteProperty(globalThis, key);
      } else {
        Reflect.set(globalThis, key, value);
      }
    }
  });

  async function renderCard(overrides: Partial<CardProps> = {}) {
    await act(() => root.render(React.createElement(SecurityFindingsCard, makeProps(overrides))));
  }

  it('derives severity options from SEVERITY_FILTERS', async () => {
    await renderCard();

    expect(optionValues(container, 'findings-severity')).toEqual([...SEVERITY_FILTERS]);
    expect(optionTexts(container, 'findings-severity')).toEqual([
      'All severities',
      'Critical',
      'High',
      'Medium',
      'Low',
    ]);
  });

  it('derives outcome options from OUTCOME_FILTERS including analyzing', async () => {
    await renderCard();

    expect(optionValues(container, 'findings-outcome')).toEqual([...OUTCOME_FILTERS]);
    const texts = optionTexts(container, 'findings-outcome');
    expect(texts).toHaveLength(OUTCOME_FILTERS.length);
    expect(texts[OUTCOME_FILTERS.indexOf('analyzing')]).toBe('Analyzing');
    expect(texts).toContain('All outcomes');
    expect(texts).toContain('Not analyzed');
    expect(texts).toContain('Dismissed');
  });

  it('derives sort options from SORT_OPTIONS and respects showSla', async () => {
    await renderCard({ showSla: true });

    expect(optionValues(container, 'findings-sort')).toEqual([...SORT_OPTIONS]);
    expect(optionTexts(container, 'findings-sort')).toEqual([
      'Severity',
      'Severity',
      'SLA due date',
    ]);
    const icons = Array.from(
      container.querySelectorAll(
        '[data-select-id="findings-sort"] [data-select-value] [data-lucide]'
      )
    ).map(element => element.getAttribute('data-lucide'));
    expect(icons).toEqual(['ArrowDown', 'ArrowUp']);

    await renderCard({ showSla: false });

    expect(optionValues(container, 'findings-sort')).toEqual(
      SORT_OPTIONS.filter(option => option !== 'sla_due_at_asc')
    );
  });

  it('selects analyzing without clearing the active status filter', async () => {
    const onFiltersChange = jest.fn();
    const filters = { status: 'open' as const, outcomeFilter: undefined };
    await renderCard({ filters, onFiltersChange });

    const analyzingButton = container.querySelector(
      '[data-select-id="findings-outcome"] [data-select-value="analyzing"]'
    ) as HTMLButtonElement;
    await act(() => analyzingButton.click());

    expect(onFiltersChange).toHaveBeenCalledWith({
      ...filters,
      outcomeFilter: 'analyzing',
      status: 'open',
    });
  });

  it('clears the status filter when selecting a status-implying outcome', async () => {
    const onFiltersChange = jest.fn();
    const filters = { status: 'open' as const, outcomeFilter: undefined };
    await renderCard({ filters, onFiltersChange });

    const exploitableButton = container.querySelector(
      '[data-select-id="findings-outcome"] [data-select-value="exploitable"]'
    ) as HTMLButtonElement;
    await act(() => exploitableButton.click());

    expect(onFiltersChange).toHaveBeenCalledWith({
      ...filters,
      outcomeFilter: 'exploitable',
      status: undefined,
    });
  });
});
