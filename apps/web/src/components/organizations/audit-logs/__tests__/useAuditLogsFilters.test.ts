import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { useAuditLogsFilters as UseAuditLogsFilters } from '../useAuditLogsFilters';

const mockRouterReplace = jest.fn();
const mockHistoryReplaceState = jest.fn();
let mockSearchParams = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockRouterReplace }),
  useSearchParams: () => mockSearchParams,
}));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

let useAuditLogsFiltersHook!: typeof UseAuditLogsFilters;
const mockOnFiltersChange = jest.fn();

type HookResult = ReturnType<typeof UseAuditLogsFilters>;
let hookResult!: HookResult;
let debouncedUpdates = 0;
let firstRenderFilters: HookResult['filters'] | undefined;

function Probe() {
  const result = useAuditLogsFiltersHook({ onFiltersChange: mockOnFiltersChange });
  hookResult = result;
  if (firstRenderFilters === undefined) {
    firstRenderFilters = result.filters;
  }
  const isFirstRender = useRef(true);
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    debouncedUpdates += 1;
  }, [result.debouncedFilters]);
  return null;
}

function installDom(initialSearch: string): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const location = {
    href: `https://app.kilo.ai/organizations/org-1/audit-logs${initialSearch ? `?${initialSearch}` : ''}`,
  };
  Object.defineProperty(window, 'location', {
    value: location,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(window, 'history', {
    value: {
      state: { navigationState: 1 },
      replaceState: (state: unknown, title: string, url: string) => {
        mockHistoryReplaceState(state, title, url);
        location.href = new URL(url, 'https://app.kilo.ai').href;
      },
    },
    configurable: true,
    writable: true,
  });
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
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

type Mounted = { root: Root; searchParams: URLSearchParams; cleanup: () => void };
let mounted: Mounted | undefined;

function mountHook(initialSearch = ''): Mounted {
  mockSearchParams = new URLSearchParams(initialSearch);
  firstRenderFilters = undefined;
  const dom = installDom(initialSearch);
  const root = createRoot(dom.container);
  const entry: Mounted = {
    root,
    searchParams: mockSearchParams,
    cleanup: () => {
      act(() => root.unmount());
      dom.cleanup();
    },
  };
  act(() => {
    root.render(createElement(Probe));
  });
  mounted = entry;
  return entry;
}

describe('useAuditLogsFilters', () => {
  beforeAll(async () => {
    ({ useAuditLogsFilters: useAuditLogsFiltersHook } = await import('../useAuditLogsFilters'));
  });

  beforeEach(() => {
    jest.useFakeTimers();
    mockRouterReplace.mockClear();
    mockHistoryReplaceState.mockClear();
    mockOnFiltersChange.mockClear();
    debouncedUpdates = 0;
  });

  afterEach(() => {
    mounted?.cleanup();
    mounted = undefined;
    jest.useRealTimers();
  });

  it('hydrates filters from URL params on the first render without a second update', () => {
    mountHook('action=organization.user.login&actorEmail=user%40example.com&fuzzySearch=login');

    expect(firstRenderFilters).toEqual({
      action: ['organization.user.login'],
      actorEmail: 'user@example.com',
      fuzzySearch: 'login',
    });
    expect(hookResult.filters).toEqual(firstRenderFilters);
    expect(hookResult.debouncedFilters).toEqual(firstRenderFilters);
    expect(debouncedUpdates).toBe(0);
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockHistoryReplaceState).not.toHaveBeenCalled();
  });

  it('commits filter changes immediately and atomically', () => {
    mountHook();

    act(() => {
      hookResult.setFilter('fuzzySearch', 'abc');
    });

    expect(hookResult.filters).toEqual({ fuzzySearch: 'abc' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'abc' });
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
    expect(debouncedUpdates).toBe(1);

    act(() => {
      hookResult.setFilter('actorEmail', 'user@example.com');
    });

    expect(hookResult.filters).toEqual({
      fuzzySearch: 'abc',
      actorEmail: 'user@example.com',
    });
    expect(hookResult.debouncedFilters).toEqual(hookResult.filters);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(2);
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(2);

    act(() => {
      jest.advanceTimersByTime(600);
    });
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(2);
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(2);
  });

  it('updates URL params with history.replaceState instead of router.replace', () => {
    mountHook('page=3&fuzzySearch=old&action=organization.user.login');

    act(() => {
      hookResult.setFilter('fuzzySearch', 'new search');
    });

    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
    expect(mockHistoryReplaceState).toHaveBeenCalledWith(
      { navigationState: 1 },
      '',
      '/organizations/org-1/audit-logs?page=3&action=organization.user.login&fuzzySearch=new+search'
    );
  });

  it('still updates filters and resets pagination when history.replaceState throws', () => {
    mountHook('fuzzySearch=old');
    mockHistoryReplaceState.mockImplementationOnce(() => {
      throw new Error('history rate limit exceeded');
    });

    expect(() => {
      act(() => {
        hookResult.setFilter('fuzzySearch', 'new');
      });
    }).not.toThrow();

    expect(hookResult.filters).toEqual({ fuzzySearch: 'new' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'new' });
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);
    expect(mockHistoryReplaceState).toHaveBeenCalledTimes(1);
  });

  it('ignores no-op filter updates', () => {
    mountHook('fuzzySearch=existing');

    act(() => {
      hookResult.setFilter('fuzzySearch', 'existing');
    });

    expect(mockHistoryReplaceState).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
  });

  it('clears filters and resets pagination', () => {
    mountHook('fuzzySearch=initial&action=organization.user.login');

    act(() => {
      hookResult.clearFilters();
    });

    expect(hookResult.filters).toEqual({});
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);
    expect(mockHistoryReplaceState).toHaveBeenCalledWith(
      { navigationState: 1 },
      '',
      '/organizations/org-1/audit-logs'
    );
  });

  it('updates filters and URL without resetting pagination through setFiltersState', () => {
    mountHook();

    act(() => {
      hookResult.setFiltersState({ fuzzySearch: 'forced' });
    });

    expect(hookResult.filters).toEqual({ fuzzySearch: 'forced' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'forced' });
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(mockHistoryReplaceState).toHaveBeenCalledWith(
      { navigationState: 1 },
      '',
      '/organizations/org-1/audit-logs?fuzzySearch=forced'
    );
  });

  it('syncs external searchParams changes into hook state', () => {
    const entry = mountHook('fuzzySearch=initial');

    expect(hookResult.filters).toEqual({ fuzzySearch: 'initial' });

    mockSearchParams = new URLSearchParams(
      'fuzzySearch=external&action=organization.user.login&actorEmail=user%40example.com'
    );
    act(() => {
      entry.root.render(createElement(Probe));
    });

    expect(hookResult.filters).toEqual({
      fuzzySearch: 'external',
      action: ['organization.user.login'],
      actorEmail: 'user@example.com',
    });
    expect(hookResult.debouncedFilters).toEqual(hookResult.filters);
    expect(mockHistoryReplaceState).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();

    mockSearchParams = new URLSearchParams('');
    act(() => {
      entry.root.render(createElement(Probe));
    });

    expect(hookResult.filters).toEqual({});
    expect(hookResult.debouncedFilters).toEqual({});
  });

  it('drops invalid action values when hydrating filters from searchParams', () => {
    mountHook('action=organization.user.login,not.a.real.action&fuzzySearch=login');

    expect(hookResult.filters).toEqual({
      action: ['organization.user.login'],
      fuzzySearch: 'login',
    });
    expect(hookResult.debouncedFilters).toEqual({
      action: ['organization.user.login'],
      fuzzySearch: 'login',
    });

    mockSearchParams = new URLSearchParams('action=not.a.real.action');
    act(() => {
      mounted?.root.render(createElement(Probe));
    });

    expect(hookResult.filters).toEqual({});
    expect(hookResult.debouncedFilters).toEqual({});
  });
});
