import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { ScopeFilters as ScopeFiltersComponent } from './ScopeFilters';

type SearchResult = {
  data: Array<{ id: string; email: string | null; name: string | null }>;
  isLoading: boolean;
};

const enabledUserQueries: string[] = [];
const enabledOrgQueries: string[] = [];
let activeUserQuery: string | null = null;
let activeOrgQuery: string | null = null;

const mockSearchUsers = jest.fn((query: string, enabled: boolean = true): SearchResult => {
  if (!enabled) {
    activeUserQuery = null;
  } else if (query !== activeUserQuery) {
    activeUserQuery = query;
    enabledUserQueries.push(query);
  }
  return {
    data: [{ id: 'user-1', email: 'alice@example.com', name: 'Alice' }],
    isLoading: false,
  };
});

const mockSearchOrganizations = jest.fn((query: string, enabled: boolean = true): SearchResult => {
  if (!enabled) {
    activeOrgQuery = null;
  } else if (query !== activeOrgQuery) {
    activeOrgQuery = query;
    enabledOrgQueries.push(query);
  }
  return {
    data: [{ id: 'org-1', email: null, name: 'Acme' }],
    isLoading: false,
  };
});

jest.mock('@/app/admin/api/code-reviews/hooks', () => ({
  useSearchUsers: (query: string, enabled?: boolean) => mockSearchUsers(query, enabled),
  useSearchOrganizations: (query: string, enabled?: boolean) =>
    mockSearchOrganizations(query, enabled),
}));

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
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

describe('ScopeFilters search debouncing', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let createRoot: typeof createReactRoot;
  let ScopeFilters: typeof ScopeFiltersComponent;
  const onSelectUser = jest.fn();
  const onSelectOrg = jest.fn();

  function renderFilters() {
    act(() => {
      root.render(
        createElement(ScopeFilters, {
          instanceId: 'test',
          ownershipType: 'all',
          onOwnershipTypeChange: jest.fn(),
          selectedUser: null,
          onSelectUser,
          onClearUser: jest.fn(),
          selectedOrg: null,
          onSelectOrg,
          onClearOrg: jest.fn(),
          hasActiveFilter: false,
          onClearFilters: jest.fn(),
        })
      );
    });
  }

  function input(id: string) {
    const element = dom.container.querySelector(`#${id}`);
    if (!element) throw new Error(`Input missing: ${id}`);
    return element as HTMLInputElement;
  }

  function editInput(id: string, value: string) {
    const element = input(id);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(element, value);
      element.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function blurInput(id: string) {
    act(() => {
      input(id).dispatchEvent(new Event('focusout', { bubbles: true }));
    });
  }

  function focusInput(id: string) {
    act(() => {
      input(id).dispatchEvent(new Event('focusin', { bubbles: true }));
    });
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    enabledUserQueries.length = 0;
    enabledOrgQueries.length = 0;
    activeUserQuery = null;
    activeOrgQuery = null;
    dom = installDom();
    ({ createRoot } = await import('react-dom/client'));
    ({ ScopeFilters } = await import('./ScopeFilters'));
    root = createRoot(dom.container);
    renderFilters();
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
    } finally {
      try {
        dom?.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  it('collapses rapid user and org typing into a single query after 300ms', async () => {
    editInput('test-user-search', 'a');
    await advanceTime(50);
    editInput('test-user-search', 'ab');
    await advanceTime(50);
    editInput('test-user-search', 'abc');
    await advanceTime(50);
    editInput('test-org-search', 'x');
    await advanceTime(25);
    editInput('test-org-search', 'xy');
    await advanceTime(224);

    expect(enabledUserQueries).toEqual([]);
    expect(enabledOrgQueries).toEqual([]);
    expect(dom.container.textContent).toContain('Searching...');

    await advanceTime(76);
    expect(enabledUserQueries).toEqual(['abc']);
    expect(enabledOrgQueries).toEqual(['xy']);
  });

  it('does not query whitespace-only input and cancels stale queries immediately', async () => {
    editInput('test-user-search', '   ');
    await advanceTime(400);
    expect(enabledUserQueries).toEqual([]);

    editInput('test-user-search', 'alice');
    await advanceTime(300);
    expect(enabledUserQueries).toEqual(['alice']);
    expect(dom.container.textContent).toContain('Alice');

    editInput('test-user-search', '  ');
    await advanceTime(400);
    expect(enabledUserQueries).toEqual(['alice']);
    expect(dom.container.textContent).not.toContain('Alice');

    editInput('test-user-search', 'alice');
    await advanceTime(100);
    editInput('test-user-search', '');
    await advanceTime(400);
    expect(enabledUserQueries).toEqual(['alice']);
  });

  it('shows Searching instead of stale results while the debounce is pending', async () => {
    editInput('test-user-search', 'alice');
    await advanceTime(300);
    expect(dom.container.textContent).toContain('Alice');

    editInput('test-user-search', 'alicia');
    expect(dom.container.textContent).toContain('Searching...');
    expect(dom.container.textContent).not.toContain('Alice');

    await advanceTime(300);
    expect(enabledUserQueries).toEqual(['alice', 'alicia']);
  });

  it('clears search state on selection and cancels pending queries on unmount', async () => {
    editInput('test-org-search', 'acme');
    await advanceTime(300);
    const orgButton = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
      candidate.textContent?.includes('Acme')
    );
    if (!orgButton) throw new Error('Org result missing');
    act(() => {
      orgButton.click();
    });
    expect(onSelectOrg).toHaveBeenCalledTimes(1);
    await advanceTime(400);
    expect(enabledOrgQueries).toEqual(['acme']);

    editInput('test-org-search', 'pending');
    act(() => root.unmount());
    await advanceTime(400);
    expect(enabledOrgQueries).toEqual(['acme']);
  });

  it('keeps user and org dropdowns open when refocused within the blur delay', async () => {
    editInput('test-user-search', 'alice');
    editInput('test-org-search', 'acme');
    await advanceTime(300);
    expect(dom.container.textContent).toContain('Alice');
    expect(dom.container.textContent).toContain('Acme');

    blurInput('test-user-search');
    blurInput('test-org-search');
    await advanceTime(100);
    focusInput('test-user-search');
    focusInput('test-org-search');
    await advanceTime(200);

    expect(dom.container.textContent).toContain('Alice');
    expect(dom.container.textContent).toContain('Acme');
  });

  it('clears the pending blur timeout when a search result is selected', async () => {
    editInput('test-user-search', 'alice');
    await advanceTime(300);

    const originalSetTimeout = globalThis.setTimeout;
    const blurTimers: ReturnType<typeof setTimeout>[] = [];
    const setTimeoutSpy = jest
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) => {
        const timer = originalSetTimeout(callback, delay, ...args);
        if (delay === 200) blurTimers.push(timer);
        return timer;
      });
    const clearTimeoutSpy = jest.spyOn(globalThis, 'clearTimeout');

    try {
      blurInput('test-user-search');
      expect(blurTimers).toHaveLength(1);

      const userButton = Array.from(dom.container.querySelectorAll('button')).find(candidate =>
        candidate.textContent?.includes('Alice')
      );
      if (!userButton) throw new Error('User result missing');
      act(() => {
        userButton.click();
      });

      expect(clearTimeoutSpy).toHaveBeenCalledWith(blurTimers[0]);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('clears pending blur timeouts on unmount', async () => {
    editInput('test-user-search', 'alice');
    editInput('test-org-search', 'acme');
    await advanceTime(300);
    blurInput('test-user-search');
    blurInput('test-org-search');
    expect(jest.getTimerCount()).toBe(2);

    act(() => root.unmount());
    expect(jest.getTimerCount()).toBe(0);
  });
});
