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

async function advanceTime(milliseconds: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds);
  });
}

const WAIT_MS = 300;

describe('AuditLogsFilters text filter debouncing', () => {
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
    jest.useFakeTimers();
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
      try {
        dom?.cleanup();
      } finally {
        jest.useRealTimers();
      }
    }
  });

  it('updates fuzzySearch input immediately and commits once after the debounce window', async () => {
    renderFilters();
    const input = searchInput();

    editInput(input, 'a');
    editInput(input, 'ab');
    editInput(input, 'abc');

    expect(input.value).toBe('abc');
    expect(onFilterChange).not.toHaveBeenCalled();

    await advanceTime(WAIT_MS - 1);
    expect(onFilterChange).not.toHaveBeenCalled();

    await advanceTime(1);
    expect(onFilterChange).toHaveBeenCalledTimes(1);
    expect(onFilterChange).toHaveBeenCalledWith('fuzzySearch', 'abc');
    expect(input.value).toBe('abc');
  });

  it('debounces actorEmail typing and commits undefined when cleared', async () => {
    renderFilters();
    expandFilters();
    const input = actorEmailInput();

    editInput(input, 'u');
    editInput(input, 'user@example.com');
    expect(input.value).toBe('user@example.com');
    expect(onFilterChange).not.toHaveBeenCalled();

    await advanceTime(WAIT_MS);
    expect(onFilterChange).toHaveBeenCalledTimes(1);
    expect(onFilterChange).toHaveBeenLastCalledWith('actorEmail', 'user@example.com');

    // Simulate the parent applying the committed filter before the next edit.
    renderFilters({ actorEmail: 'user@example.com' });
    editInput(input, '');
    expect(input.value).toBe('');
    expect(onFilterChange).toHaveBeenCalledTimes(1);

    await advanceTime(WAIT_MS);
    expect(onFilterChange).toHaveBeenCalledTimes(2);
    expect(onFilterChange).toHaveBeenLastCalledWith('actorEmail', undefined);
  });

  it('does not commit when a text input reverts to the committed filter before the timer fires', async () => {
    renderFilters({ fuzzySearch: 'existing' });

    editInput(searchInput(), 'existingx');
    editInput(searchInput(), 'existing');

    await advanceTime(WAIT_MS * 2);
    expect(onFilterChange).not.toHaveBeenCalled();
  });

  it('cancels pending timers and resets text inputs when clearing filters', async () => {
    renderFilters({ actorEmail: 'old@example.com' });
    expandFilters();

    editInput(searchInput(), 'pending search');
    editInput(actorEmailInput(), 'pending@example.com');

    const clearButton = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes('Clear filters')
    );
    if (!clearButton) throw new Error('Clear filters button missing');

    act(() => {
      clearButton.dispatchEvent(new Event('click', { bubbles: true }));
    });

    expect(onClearFilters).toHaveBeenCalledTimes(1);
    expect(searchInput().value).toBe('');
    expect(actorEmailInput().value).toBe('');

    await advanceTime(WAIT_MS * 2);
    expect(onFilterChange).not.toHaveBeenCalled();
  });

  it('clears pending timers on unmount', async () => {
    renderFilters();

    editInput(searchInput(), 'typing');
    act(() => root.unmount());
    await advanceTime(WAIT_MS * 2);

    expect(onFilterChange).not.toHaveBeenCalled();
  });

  it('synchronizes external filter updates without clobbering in-progress typing', async () => {
    renderFilters({ fuzzySearch: 'initial' });
    expect(searchInput().value).toBe('initial');

    renderFilters({ fuzzySearch: 'from-url' });
    expect(searchInput().value).toBe('from-url');

    editInput(searchInput(), 'typing');
    renderFilters({ fuzzySearch: 'from-url', actorEmail: 'other@example.com' });
    expect(searchInput().value).toBe('typing');

    await advanceTime(WAIT_MS);
    expect(onFilterChange).toHaveBeenCalledTimes(1);
    expect(onFilterChange).toHaveBeenCalledWith('fuzzySearch', 'typing');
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
