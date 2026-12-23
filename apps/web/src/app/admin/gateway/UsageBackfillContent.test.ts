import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { UsageBackfillContent as ContentComponent } from './UsageBackfillContent';

type BackfillState = 'unconfigured' | 'paused' | 'unsettled' | 'running' | 'complete';

type BackfillStatus = {
  state: BackfillState;
  enabled: boolean;
  scanned: number;
  inserted: number;
  cursorAt: string | null;
  endAt: string | null;
  lastStartedAt: string | null;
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
  batchRows: 500,
  intervalMs: 5_000,
  maxBatches: 10,
});

const mockMutate = jest.fn();
const mockSetPacing = jest.fn();
const mockInvalidate = jest.fn();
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
const mockPacingMutation = { isPending: false, mutate: mockSetPacing };
const mockPacingOptions = jest.fn(
  (_options: {
    onSettled: (result: undefined, error: { data: { code: string } } | null) => Promise<void>;
  }) => mockPacingMutation
);

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockStatusQuery,
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
  useMutation: (options: unknown) => options,
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      usageBackfill: {
        get: {
          queryOptions: () => ({ kind: 'status' }),
          queryKey: () => ['usage-backfill'],
        },
        setEnabled: { mutationOptions: () => mockToggleMutation },
        setPacing: { mutationOptions: mockPacingOptions },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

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
    mockPacingMutation.isPending = false;
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    const globals = {
      React,
      window,
      document,
      // Radix constructs fragments directly; linkedom only supports the document factory.
      DocumentFragment: function () {
        return document.createDocumentFragment();
      },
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

  function select(id: string, key: string) {
    const trigger = container.querySelector<HTMLButtonElement>(`#${id}`);
    if (!trigger) throw new Error(`Select ${id} missing`);
    act(() => {
      trigger.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true }), { key }));
    });
  }

  function saveButton() {
    const button = container.querySelector<HTMLButtonElement>(
      'button[aria-describedby="backfill-pacing-help"]'
    );
    if (!button) throw new Error('Save pacing button missing');
    return button;
  }

  it.each(['unconfigured', 'complete'] as const)('hides pacing controls while %s', state => {
    mockStatusQuery.data = { ...baseStatus(), state };
    render();

    expect(container.querySelector('[role="combobox"]')).toBeNull();
    expect(container.textContent).not.toContain('Save pacing');
  });

  it.each(['running', 'unsettled', 'paused'] as const)(
    'previews and saves pacing without changing activation while %s',
    state => {
      mockStatusQuery.data = { ...baseStatus(), state, enabled: state !== 'paused' };
      render();

      expect(saveButton().disabled).toBe(true);
      expect(container.textContent).toContain('Up to 5,000 rows/min');
      select('backfill-rows', '1');
      select('backfill-interval', '2');
      expect(container.textContent).toContain('Up to 25,000 rows/min');
      expect(container.textContent).toContain('500 rows per batch · 5s between starts');
      expect(mockSetPacing).not.toHaveBeenCalled();

      expect(saveButton().disabled).toBe(false);
      act(() => saveButton().click());
      expect(mockSetPacing).toHaveBeenCalledWith({
        expected: { batchRows: 500, intervalMs: 5_000 },
        expectedEnabled: state !== 'paused',
        pacing: { batchRows: 1_000, intervalMs: 2_000 },
      });
      expect(mockMutate).not.toHaveBeenCalled();
    }
  );

  it('preserves the original pace across polls and reloads the latest settings after a conflict', async () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'running', enabled: true };
    render();
    select('backfill-rows', '2');
    mockStatusQuery.data = { ...mockStatusQuery.data, intervalMs: 10_000, maxBatches: 5 };
    render();
    select('backfill-interval', '2');
    act(() => saveButton().click());
    expect(mockSetPacing).toHaveBeenCalledWith({
      expected: { batchRows: 500, intervalMs: 5_000 },
      expectedEnabled: true,
      pacing: { batchRows: 250, intervalMs: 2_000 },
    });

    await act(async () => {
      await mockPacingOptions.mock.calls[0][0].onSettled(undefined, { data: { code: 'CONFLICT' } });
    });
    expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['usage-backfill'] });
    expect(container.textContent).toContain('Up to 2,500 rows/min');
    expect(saveButton().disabled).toBe(true);
  });

  it.each(['saving', 'toggling', 'query error'])('blocks pacing edits during %s', condition => {
    mockStatusQuery.data = { ...baseStatus(), state: 'paused' };
    render();
    select('backfill-rows', '2');
    mockPacingMutation.isPending = condition === 'saving';
    mockToggleMutation.isPending = condition === 'toggling';
    mockStatusQuery.isError = condition === 'query error';
    render();

    expect(container.querySelectorAll('[role="combobox"][disabled]')).toHaveLength(2);
    expect(saveButton().disabled).toBe(true);
    expect(toggleSwitch().disabled).toBe(true);
  });

  it.each(['unconfigured', 'unsettled', 'running', 'paused'] as const)(
    'allows toggling while %s and sends the current state with the next enabled value',
    state => {
      const data = {
        ...baseStatus(),
        state,
        enabled: state === 'unsettled' || state === 'running',
      };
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
        expectedPacing: { batchRows: 500, intervalMs: 5_000 },
      });
    }
  );

  it('disables the switch when the backfill is complete', () => {
    mockStatusQuery.data = { ...baseStatus(), state: 'complete', enabled: false };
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
});
