import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { EnkryptLimits } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type { EnkryptLimitsContent as ContentComponent } from './EnkryptLimitsContent';

type MutationOptions = {
  onSuccess?: (limits: EnkryptLimits) => void;
};

const mockMutate = jest.fn();
const mockRefetch = jest.fn();
const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());
const mockQuery: {
  data: EnkryptLimits | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: typeof mockRefetch;
} = {
  data: undefined,
  isLoading: false,
  error: null,
  refetch: mockRefetch,
};
const mockSetQueryData = jest.fn((_key: unknown, value: EnkryptLimits) => {
  mockQuery.data = value;
});
let mockIsPending = false;
let mockCapturedMutation: MutationOptions | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQuery,
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
  useMutation: (options: MutationOptions) => {
    mockCapturedMutation = options;
    return { isPending: mockIsPending, mutate: mockMutate };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      gatewayConfig: {
        getEnkryptLimits: {
          queryOptions: () => ({ kind: 'config' }),
          queryKey: () => ['enkrypt-limits'],
        },
        setEnkryptLimits: {
          mutationOptions: (options: MutationOptions) => options,
        },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

describe('EnkryptLimitsContent', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Content: typeof ContentComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCapturedMutation = undefined;
    mockIsPending = false;
    mockQuery.isLoading = false;
    mockQuery.error = null;
    mockQuery.data = { calls_per_minute: 1000, timeout_ms: 60_000, max_scan_characters: 100_000 };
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
      HTMLInputElement: window.HTMLInputElement,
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
    ({ EnkryptLimitsContent: Content } = await import('./EnkryptLimitsContent'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Content)));
  }

  function input(key: string) {
    const found = container.querySelector<HTMLInputElement>(`#enkrypt-limits-${key}`);
    if (!found) throw new Error(`Input missing: ${key}`);
    return found;
  }

  function edit(key: string, value: string) {
    const field = input(key);
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (!setter) throw new Error('Input value setter missing');
    act(() => {
      setter.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function button(label: string) {
    const found = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === label
    );
    if (!found) throw new Error(`Button missing: ${label}`);
    return found;
  }

  it('saves edits and clears the draft on success', () => {
    render();
    edit('callsPerMinute', '2000');
    act(() => button('Save').click());

    expect(mockMutate).toHaveBeenCalledWith({
      calls_per_minute: 2000,
      timeout_ms: 60_000,
      max_scan_characters: 100_000,
    });

    const saved = { calls_per_minute: 2000, timeout_ms: 60_000, max_scan_characters: 100_000 };
    act(() => mockCapturedMutation?.onSuccess?.(saved));

    expect(mockSetQueryData).toHaveBeenCalledWith(['enkrypt-limits'], saved);
    expect(input('callsPerMinute').value).toBe('2000');
    expect(button('Save').disabled).toBe(true);
  });

  it('disables the inputs while a save is in flight', () => {
    render();
    edit('callsPerMinute', '2000');
    mockIsPending = true;
    render();

    expect(input('callsPerMinute').disabled).toBe(true);
    expect(input('timeoutSeconds').disabled).toBe(true);
    expect(input('maxScanCharacters').disabled).toBe(true);
  });
});
