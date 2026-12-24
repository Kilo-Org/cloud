import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement, useEffect, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  AuditLogsFilters,
  useAuditLogsFilters as UseAuditLogsFilters,
} from '../useAuditLogsFilters';
import type { AuditLogAction } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';

const mockReplace = jest.fn();
let mockSearchParams = new URLSearchParams();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace }),
  useSearchParams: () => mockSearchParams,
}));

// Since we can't easily test the full hook without a React environment,
// let's at least test the serialization functions by extracting them
// This is a basic test to verify our URL parameter logic

describe('AuditLogsFilters URL Serialization', () => {
  // Helper functions extracted from the hook for testing
  function serializeFiltersToParams(filters: AuditLogsFilters): URLSearchParams {
    const params = new URLSearchParams();

    if (filters.action && filters.action.length > 0) {
      params.set('action', filters.action.join(','));
    }
    if (filters.actorEmail) {
      params.set('actorEmail', filters.actorEmail);
    }
    if (filters.fuzzySearch) {
      params.set('fuzzySearch', filters.fuzzySearch);
    }
    if (filters.startTime) {
      params.set('startTime', filters.startTime.toISOString());
    }
    if (filters.endTime) {
      params.set('endTime', filters.endTime.toISOString());
    }

    return params;
  }

  function deserializeFiltersFromParams(searchParams: URLSearchParams): AuditLogsFilters {
    const filters: AuditLogsFilters = {};

    const actionParam = searchParams.get('action');
    if (actionParam) {
      filters.action = actionParam.split(',') as AuditLogAction[];
    }

    const actorEmailParam = searchParams.get('actorEmail');
    if (actorEmailParam) {
      filters.actorEmail = actorEmailParam;
    }

    const fuzzySearchParam = searchParams.get('fuzzySearch');
    if (fuzzySearchParam) {
      filters.fuzzySearch = fuzzySearchParam;
    }

    const startTimeParam = searchParams.get('startTime');
    if (startTimeParam) {
      try {
        const date = new Date(startTimeParam);
        if (!isNaN(date.getTime())) {
          filters.startTime = date;
        }
      } catch {
        // Ignore invalid dates
      }
    }

    const endTimeParam = searchParams.get('endTime');
    if (endTimeParam) {
      try {
        const date = new Date(endTimeParam);
        if (!isNaN(date.getTime())) {
          filters.endTime = date;
        }
      } catch {
        // Ignore invalid dates
      }
    }

    return filters;
  }

  it('should serialize filters to URL parameters correctly', () => {
    const filters: AuditLogsFilters = {
      action: ['organization.user.login', 'organization.user.logout'] as AuditLogAction[],
      actorEmail: 'test@example.com',
      fuzzySearch: 'test search',
      startTime: new Date('2023-01-01T00:00:00.000Z'),
      endTime: new Date('2023-12-31T23:59:59.999Z'),
    };

    const params = serializeFiltersToParams(filters);

    expect(params.get('action')).toBe('organization.user.login,organization.user.logout');
    expect(params.get('actorEmail')).toBe('test@example.com');
    expect(params.get('fuzzySearch')).toBe('test search');
    expect(params.get('startTime')).toBe('2023-01-01T00:00:00.000Z');
    expect(params.get('endTime')).toBe('2023-12-31T23:59:59.999Z');
  });

  it('should deserialize URL parameters to filters correctly', () => {
    const params = new URLSearchParams();
    params.set('action', 'organization.user.login,organization.user.logout');
    params.set('actorEmail', 'test@example.com');
    params.set('fuzzySearch', 'test search');
    params.set('startTime', '2023-01-01T00:00:00.000Z');
    params.set('endTime', '2023-12-31T23:59:59.999Z');

    const filters = deserializeFiltersFromParams(params);

    expect(filters.action).toEqual(['organization.user.login', 'organization.user.logout']);
    expect(filters.actorEmail).toBe('test@example.com');
    expect(filters.fuzzySearch).toBe('test search');
    expect(filters.startTime).toEqual(new Date('2023-01-01T00:00:00.000Z'));
    expect(filters.endTime).toEqual(new Date('2023-12-31T23:59:59.999Z'));
  });

  it('should handle empty filters correctly', () => {
    const filters = {};
    const params = serializeFiltersToParams(filters);

    expect(params.toString()).toBe('');
  });

  it('should handle partial filters correctly', () => {
    const filters: AuditLogsFilters = {
      actorEmail: 'test@example.com',
      startTime: new Date('2023-01-01T00:00:00.000Z'),
    };

    const params = serializeFiltersToParams(filters);
    const deserializedFilters = deserializeFiltersFromParams(params);

    expect(deserializedFilters.actorEmail).toBe('test@example.com');
    expect(deserializedFilters.startTime).toEqual(new Date('2023-01-01T00:00:00.000Z'));
    expect(deserializedFilters.action).toBeUndefined();
    expect(deserializedFilters.fuzzySearch).toBeUndefined();
    expect(deserializedFilters.endTime).toBeUndefined();
  });

  it('should handle invalid date parameters gracefully', () => {
    const params = new URLSearchParams();
    params.set('startTime', 'invalid-date');
    params.set('endTime', 'also-invalid');

    const filters = deserializeFiltersFromParams(params);

    expect(filters.startTime).toBeUndefined();
    expect(filters.endTime).toBeUndefined();
  });
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

let useAuditLogsFiltersHook!: typeof UseAuditLogsFilters;
const mockOnFiltersChange = jest.fn();

type HookResult = ReturnType<typeof UseAuditLogsFilters>;
let hookResult!: HookResult;
let debouncedUpdates = 0;

function Probe() {
  const result = useAuditLogsFiltersHook({ onFiltersChange: mockOnFiltersChange });
  hookResult = result;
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

function installDom(): { container: HTMLElement; cleanup: () => void } {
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
  Object.defineProperty(window, 'location', {
    value: { href: 'https://app.kilo.ai/organizations/org-1/audit-logs' },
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
  const dom = installDom();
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
  debouncedUpdates = 0;
  mounted = entry;
  return entry;
}

describe('useAuditLogsFilters debouncing', () => {
  beforeAll(async () => {
    ({ useAuditLogsFilters: useAuditLogsFiltersHook } = await import('../useAuditLogsFilters'));
  });

  beforeEach(() => {
    jest.useFakeTimers();
    mockReplace.mockClear();
    mockOnFiltersChange.mockClear();
    debouncedUpdates = 0;
  });

  afterEach(() => {
    mounted?.cleanup();
    mounted = undefined;
    jest.useRealTimers();
  });

  it('updates text inputs immediately and coalesces debounced navigation and query updates', () => {
    mountHook();

    act(() => {
      hookResult.setFilter('fuzzySearch', 'a');
      hookResult.setFilter('fuzzySearch', 'ab');
      hookResult.setFilter('fuzzySearch', 'abc');
      hookResult.setFilter('actorEmail', 'u');
      hookResult.setFilter('actorEmail', 'user@example.com');
    });

    expect(hookResult.filters).toEqual({
      fuzzySearch: 'abc',
      actorEmail: 'user@example.com',
    });
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(debouncedUpdates).toBe(0);

    act(() => {
      jest.advanceTimersByTime(299);
    });
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockReplace).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(1);
    });

    expect(hookResult.debouncedFilters).toEqual({
      fuzzySearch: 'abc',
      actorEmail: 'user@example.com',
    });
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);
    expect(debouncedUpdates).toBe(1);
    expect(mockReplace.mock.calls[0]?.[0]).toContain('fuzzySearch=abc');
    expect(mockReplace.mock.calls[0]?.[0]).toContain('actorEmail=user%40example.com');
  });

  it('skips all work when a debounced input reverts to the last committed value', () => {
    mountHook();

    act(() => {
      hookResult.setFilter('fuzzySearch', 'abc');
      hookResult.setFilter('fuzzySearch', '');
    });

    expect(hookResult.filters).toEqual({ fuzzySearch: '' });
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(debouncedUpdates).toBe(0);

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(debouncedUpdates).toBe(0);
  });

  it('commits discrete filters, clear, and state updates immediately, cancelling timers', () => {
    mountHook();

    act(() => {
      hookResult.setFilter('fuzzySearch', 'typed');
      hookResult.setFilter('action', ['organization.user.login']);
    });

    expect(hookResult.debouncedFilters).toEqual({
      fuzzySearch: 'typed',
      action: ['organization.user.login'],
    });
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);
    expect(debouncedUpdates).toBe(1);

    act(() => {
      hookResult.setFilter('fuzzySearch', 'pending');
      hookResult.clearFilters();
    });
    expect(hookResult.debouncedFilters).toEqual({});
    expect(mockReplace).toHaveBeenCalledTimes(2);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(2);

    act(() => {
      hookResult.setFilter('fuzzySearch', 'pending-again');
      hookResult.setFiltersState({ fuzzySearch: 'forced' });
    });
    expect(hookResult.filters).toEqual({ fuzzySearch: 'forced' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'forced' });
    expect(mockReplace).toHaveBeenCalledTimes(3);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(2);

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'forced' });
    expect(mockReplace).toHaveBeenCalledTimes(3);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending debounce timer on unmount', () => {
    const entry = mountHook();

    act(() => {
      hookResult.setFilter('fuzzySearch', 'pending');
    });
    expect(hookResult.filters).toEqual({ fuzzySearch: 'pending' });

    entry.cleanup();
    mounted = undefined;

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();
    expect(debouncedUpdates).toBe(0);
  });

  it('syncs external searchParams when idle without clobbering in-progress typing', () => {
    const entry = mountHook('fuzzySearch=initial');

    expect(hookResult.filters).toEqual({ fuzzySearch: 'initial' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'initial' });

    act(() => {
      hookResult.setFilter('fuzzySearch', 'typing');
    });

    mockSearchParams = new URLSearchParams('fuzzySearch=external');
    act(() => {
      entry.root.render(createElement(Probe));
    });

    expect(hookResult.filters).toEqual({ fuzzySearch: 'typing' });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'initial' });
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockOnFiltersChange).not.toHaveBeenCalled();

    act(() => {
      jest.advanceTimersByTime(300);
    });
    expect(hookResult.debouncedFilters).toEqual({ fuzzySearch: 'typing' });
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockOnFiltersChange).toHaveBeenCalledTimes(1);

    mockSearchParams = new URLSearchParams('fuzzySearch=external&action=organization.user.login');
    act(() => {
      entry.root.render(createElement(Probe));
    });

    expect(hookResult.filters).toEqual({
      fuzzySearch: 'external',
      action: ['organization.user.login'],
    });
    expect(hookResult.debouncedFilters).toEqual({
      fuzzySearch: 'external',
      action: ['organization.user.login'],
    });
  });
});
