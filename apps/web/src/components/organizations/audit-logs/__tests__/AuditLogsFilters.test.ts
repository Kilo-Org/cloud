import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { AuditLogsFilters as AuditLogsFiltersComponent } from '../AuditLogsFilters';
import type { AuditLogsFilters as AuditLogsFilterValues } from '../useAuditLogsFilters';

const mockReact = { createElement: React.createElement };

jest.mock('lucide-react', () => new Proxy({}, { get: () => () => null }));

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: ComponentProps<'label'>) =>
    mockReact.createElement('label', props, children as ReactNode),
}));

jest.mock('@/components/ui/button', () => ({
  Button: ({
    children,
    onClick,
    variant: _variant,
    size: _size,
    ...props
  }: ComponentProps<'button'> & { variant?: string; size?: string }) =>
    mockReact.createElement('button', { ...props, type: 'button', onClick }, children as ReactNode),
}));

jest.mock('@/components/ui/dropdown-menu', () => {
  const Box = ({ children }: { children?: ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    DropdownMenu: Box,
    DropdownMenuContent: Box,
    DropdownMenuCheckboxItem: Box,
    DropdownMenuTrigger: Box,
    DropdownMenuLabel: Box,
    DropdownMenuSeparator: () => null,
  };
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const linkedom = requireFromHere('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('https://example.test/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  document.oninput = null;
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

describe('AuditLogsFilters controlled text filters', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let createRoot: typeof createReactRoot;
  let AuditLogsFilters: typeof AuditLogsFiltersComponent;
  const onFilterChange = jest.fn();
  const onClearFilters = jest.fn();

  function renderFilters(filters: AuditLogsFilterValues = {}) {
    act(() => {
      root.render(
        createElement(AuditLogsFilters, {
          filters,
          onFilterChange,
          onClearFilters,
          availableActions: [],
        })
      );
    });
  }

  function searchInput() {
    const element = dom.container.querySelector('input[placeholder="Search logs..."]');
    if (!element) throw new Error('Search input missing');
    return element as HTMLInputElement;
  }

  function actorEmailInput() {
    const element = dom.container.querySelector('#actor-email-filter');
    if (!element) throw new Error('Actor email input missing');
    return element as HTMLInputElement;
  }

  function expandFilters() {
    const button = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes('Filters')
    );
    if (!button) throw new Error('Filters toggle missing');
    act(() => {
      button.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  function editInput(element: HTMLInputElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ AuditLogsFilters } = await import('../AuditLogsFilters'));
    root = createRoot(dom.container);
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
    } finally {
      dom?.cleanup();
    }
  });

  it('delegates fuzzySearch input changes immediately without component debouncing', () => {
    renderFilters();
    const input = searchInput();

    editInput(input, 'a');
    editInput(input, 'ab');
    editInput(input, 'abc');

    expect(onFilterChange.mock.calls).toEqual([
      ['fuzzySearch', 'a'],
      ['fuzzySearch', 'ab'],
      ['fuzzySearch', 'abc'],
    ]);
  });

  it('renders fuzzySearch and actorEmail directly from the controlled filters prop', () => {
    renderFilters({ fuzzySearch: 'initial', actorEmail: 'initial@example.com' });
    expandFilters();

    expect(searchInput().value).toBe('initial');
    expect(actorEmailInput().value).toBe('initial@example.com');

    renderFilters({ fuzzySearch: 'from-url', actorEmail: 'updated@example.com' });
    expect(searchInput().value).toBe('from-url');
    expect(actorEmailInput().value).toBe('updated@example.com');
  });

  it('delegates actorEmail changes immediately and normalizes empty strings to undefined', () => {
    renderFilters({ actorEmail: 'user@example.com' });
    expandFilters();
    const input = actorEmailInput();

    editInput(input, '');
    expect(onFilterChange).toHaveBeenLastCalledWith('actorEmail', undefined);

    editInput(input, 'next@example.com');
    expect(onFilterChange).toHaveBeenLastCalledWith('actorEmail', 'next@example.com');
  });

  it('clears filters by delegating to onClearFilters and reflects the parent reset', () => {
    renderFilters({ fuzzySearch: 'search', actorEmail: 'user@example.com' });
    expandFilters();

    const clearButton = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes('Clear filters')
    );
    if (!clearButton) throw new Error('Clear filters button missing');

    act(() => {
      clearButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onClearFilters).toHaveBeenCalledTimes(1);
    expect(onFilterChange).not.toHaveBeenCalled();

    renderFilters({});
    expect(searchInput().value).toBe('');
    expect(actorEmailInput().value).toBe('');
  });

  it('falls back to the canonical AuditLogAction options when availableActions is omitted', () => {
    act(() => {
      root.render(
        createElement(AuditLogsFilters, {
          filters: {},
          onFilterChange,
          onClearFilters,
        })
      );
    });
    expandFilters();

    const labels = Array.from(dom.container.querySelectorAll('div')).map(
      element => element.textContent ?? ''
    );
    expect(labels.some(label => label.includes('named policy change'))).toBe(true);
  });

  it('renders exactly the explicitly supplied availableActions list', () => {
    act(() => {
      root.render(
        createElement(AuditLogsFilters, {
          filters: {},
          onFilterChange,
          onClearFilters,
          availableActions: ['organization.user.login'],
        })
      );
    });
    expandFilters();

    const text = dom.container.textContent ?? '';
    expect(text).toContain('user login');
    expect(text).not.toContain('named policy change');
  });

  it('applies non-text filter changes immediately', () => {
    renderFilters();
    expandFilters();

    const dateInput = dom.container.querySelector('#start-time-filter') as HTMLInputElement | null;
    if (!dateInput) throw new Error('Start time input missing');

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(dateInput, '2026-01-02');
      dateInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(onFilterChange).toHaveBeenCalledTimes(1);
    const [key, value] = onFilterChange.mock.calls[0] as [string, Date];
    expect(key).toBe('startTime');
    expect(value.toISOString().startsWith('2026-01-02T')).toBe(true);
  });
});
