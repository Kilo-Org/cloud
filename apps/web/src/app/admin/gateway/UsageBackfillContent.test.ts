import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import type { UsageBackfillContent as ContentComponent } from './UsageBackfillContent';

type BackfillState =
  | 'unconfigured'
  | 'paused'
  | 'indexing'
  | 'blocked'
  | 'unsettled'
  | 'running'
  | 'complete';

type BackfillStatus = {
  state: BackfillState;
  enabled: boolean;
  scanned: number;
  inserted: number;
  cursorAt: string | null;
  endAt: string | null;
  lastStartedAt: string | null;
  indexesTotal: number;
  indexesReady: number;
  batchRows: number;
  intervalMs: number;
  maxBatches: number;
};

const baseStatus = (): BackfillStatus => ({
  state: 'unconfigured',
  enabled: false,
  scanned: 0,
  inserted: 0,
  cursorAt: null,
  endAt: null,
  lastStartedAt: null,
  indexesTotal: 2,
  indexesReady: 2,
  batchRows: 5000,
  intervalMs: 60_000,
  maxBatches: 10,
});

const mockMutate = jest.fn();
const mockRefetch = jest.fn();
const mockStatusQuery: {
  data: BackfillStatus | undefined;
  isFetching: boolean;
  isError: boolean;
  refetch: typeof mockRefetch;
} = {
  data: undefined,
  isFetching: false,
  isError: false,
  refetch: mockRefetch,
};
const mockToggleMutation: {
  isPending: boolean;
  mutate: typeof mockMutate;
} = {
  isPending: false,
  mutate: mockMutate,
};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockStatusQuery,
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
  useMutation: () => mockToggleMutation,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      usageBackfill: {
        get: {
          queryOptions: () => ({ kind: 'status' }),
          queryKey: () => ['usage-backfill'],
        },
        setEnabled: { mutationOptions: jest.fn() },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('lucide-react', () => ({
  RefreshCw: (props: ComponentProps<'svg'>) => createElement('svg', props),
}));

describe('UsageBackfillContent', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Content: typeof ContentComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    Object.assign(mockStatusQuery, {
      data: baseStatus(),
      isFetching: false,
      isError: false,
    });
    Object.assign(mockToggleMutation, { isPending: false });
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLButtonElement: window.HTMLButtonElement,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot } = await import('react-dom/client');
    ({ UsageBackfillContent: Content } = await import('./UsageBackfillContent'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Content)));
  }

  function toggleSwitch() {
    const found = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    if (!found) throw new Error('Backfill switch missing');
    return found;
  }

  function progress() {
    const found = container.querySelector<HTMLElement>('[role="progressbar"]');
    if (!found) throw new Error('Indexes progress missing');
    return found;
  }

  it.each(['unconfigured', 'indexing', 'unsettled', 'running', 'paused'] as const)(
    'allows toggling while %s and sends the current state with the next enabled value',
    state => {
      const data = { ...baseStatus(), state, enabled: state !== 'unconfigured', indexesReady: 1 };
      mockStatusQuery.data = data;
      render();

      const control = toggleSwitch();
      expect(control.hasAttribute('disabled')).toBe(false);
      expect(control.getAttribute('aria-checked')).toBe(String(data.enabled));

      act(() => control.click());
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate).toHaveBeenCalledWith({
        enabled: !data.enabled,
        expectedState: state,
      });
    }
  );

  it('keeps a blocked backfill switch enabled when enabled so it can be paused', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'blocked', enabled: true };
    render();

    const control = toggleSwitch();
    expect(control.hasAttribute('disabled')).toBe(false);
    act(() => control.click());
    expect(mockMutate).toHaveBeenCalledWith({ enabled: false, expectedState: 'blocked' });
  });

  it('disables a blocked backfill switch when it is not enabled', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'blocked', enabled: false };
    render();

    expect(toggleSwitch().hasAttribute('disabled')).toBe(true);
    expect(toggleSwitch().getAttribute('aria-checked')).toBe('false');
  });

  it('disables the switch when the backfill is complete', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'complete', enabled: true, indexesReady: 2 };
    render();

    expect(toggleSwitch().hasAttribute('disabled')).toBe(true);
  });

  it('disables the switch and marks it busy while a mutation is pending', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'running', enabled: true };
    mockToggleMutation.isPending = true;
    render();

    const control = toggleSwitch();
    expect(control.hasAttribute('disabled')).toBe(true);
    expect(control.getAttribute('aria-busy')).toBe('true');
  });

  it('disables the switch and warns when stale data is shown after a query error', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'running', enabled: true };
    mockStatusQuery.isError = true;
    render();

    const control = toggleSwitch();
    expect(control.hasAttribute('disabled')).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Showing the last known status. Refresh before changing the backfill.'
    );
  });

  it('renders zero progress without dividing by zero when there are no indexes', () => {
    mockStatusQuery.data = { ...baseStatus(), indexesTotal: 0, indexesReady: 0 };
    render();

    const bar = progress();
    const indicator = bar.querySelector<HTMLElement>('[data-slot="progress-indicator"]');
    expect(bar.getAttribute('aria-valuenow')).toBe('0');
    expect(indicator?.getAttribute('style') ?? '').toContain('translateX(-100%)');
    expect(indicator?.getAttribute('style') ?? '').not.toContain('NaN');
  });

  it('renders progress as the percentage of ready indexes when indexes exist', () => {
    mockStatusQuery.data = { ...baseStatus(), indexesTotal: 4, indexesReady: 1 };
    render();

    const bar = progress();
    const indicator = bar.querySelector<HTMLElement>('[data-slot="progress-indicator"]');
    expect(bar.getAttribute('aria-valuenow')).toBe('25');
    expect(indicator?.getAttribute('style') ?? '').toContain('translateX(-75%)');
  });
});
