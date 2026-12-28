import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { GatewayConfig } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type { RoutingContent as RoutingContentComponent } from './RoutingContent';

type MutationCallbacks = {
  onSuccess?: (config: GatewayConfig) => void;
  onError?: (error: unknown) => void;
};

const mockMutate = jest.fn();
const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());
const mockQuery: { data: GatewayConfig | undefined; isLoading: boolean } = {
  data: undefined,
  isLoading: false,
};
const mockSetQueryData = jest.fn((_key: unknown, value: GatewayConfig) => {
  mockQuery.data = value;
});
let mockCapturedMutation: MutationCallbacks | undefined;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQuery,
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
  useMutation: (options: MutationCallbacks) => {
    mockCapturedMutation = options;
    return { isPending: false, mutate: mockMutate };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      gatewayConfig: {
        get: {
          queryOptions: () => ({ queryKey: ['gatewayConfig'] }),
          queryKey: () => ['gatewayConfig'],
        },
        set: {
          mutationOptions: (options: MutationCallbacks) => options,
        },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

function config(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    vercel_routing_opt_out_models: [],
    updated_at: null,
    updated_by: null,
    updated_by_email: null,
    note: null,
    ...overrides,
  };
}

describe('RoutingContent', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Content: typeof RoutingContentComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCapturedMutation = undefined;
    mockQuery.isLoading = false;
    mockQuery.data = config();
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    Object.defineProperty(window.HTMLTextAreaElement.prototype, 'defaultValue', {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return this.textContent ?? '';
      },
      set(this: HTMLTextAreaElement, value: string) {
        this.textContent = value;
      },
    });
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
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
    ({ RoutingContent: Content } = await import('./RoutingContent'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Content)));
  }

  function editInput(id: string, value: string) {
    const input = container.querySelector<HTMLTextAreaElement>(`#${id}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (!input || !setter) throw new Error(`Textarea missing: ${id}`);
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function inputValue(id: string) {
    const input = container.querySelector<HTMLTextAreaElement>(`#${id}`);
    if (!input) throw new Error(`Textarea missing: ${id}`);
    return input.value;
  }

  function button(label: string) {
    const found = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === label
    );
    if (!found) throw new Error(`Button missing: ${label}`);
    return found;
  }

  it('derives dirty state from the saved baseline and clears it when edits revert', () => {
    mockQuery.data = config({
      vercel_routing_opt_out_models: ['provider/model-a'],
      note: 'initial note',
    });
    render();

    expect(inputValue('routing-opt-out-models')).toBe('provider/model-a');
    expect(inputValue('routing-note')).toBe('initial note');
    expect(button('Save').disabled).toBe(true);

    editInput('routing-opt-out-models', 'provider/model-b');
    expect(button('Save').disabled).toBe(false);

    editInput('routing-note', 'changed note');
    expect(button('Save').disabled).toBe(false);

    editInput('routing-opt-out-models', 'provider/model-a');
    expect(button('Save').disabled).toBe(false);

    editInput('routing-note', 'initial note');
    expect(button('Save').disabled).toBe(true);

    mockQuery.data = config({
      vercel_routing_opt_out_models: ['server/model'],
      note: 'server note',
    });
    render();
    expect(inputValue('routing-opt-out-models')).toBe('server/model');
    expect(inputValue('routing-note')).toBe('server note');
    expect(button('Save').disabled).toBe(true);
  });

  it('uses refetched data when idle and preserves both fields of an active draft', () => {
    mockQuery.data = config({
      vercel_routing_opt_out_models: ['provider/model-a'],
      note: 'initial note',
    });
    render();

    mockQuery.data = config({
      vercel_routing_opt_out_models: ['server/model-one'],
      note: 'server note',
    });
    render();
    expect(inputValue('routing-opt-out-models')).toBe('server/model-one');
    expect(inputValue('routing-note')).toBe('server note');
    expect(button('Save').disabled).toBe(true);

    editInput('routing-opt-out-models', 'local/model');
    editInput('routing-note', 'local note');

    mockQuery.data = config({
      vercel_routing_opt_out_models: ['server/model-two'],
      note: 'server note two',
    });
    render();
    expect(inputValue('routing-opt-out-models')).toBe('local/model');
    expect(inputValue('routing-note')).toBe('local note');
    expect(button('Save').disabled).toBe(false);
  });

  it('updates the query cache with the saved config and clears the draft on success', () => {
    mockQuery.data = config({
      vercel_routing_opt_out_models: ['provider/model-a'],
      note: 'initial note',
    });
    render();

    editInput('routing-opt-out-models', ' Provider/Model-B \n\nOther/Model-C ');
    editInput('routing-note', '  updated note  ');
    act(() => button('Save').click());

    expect(mockMutate).toHaveBeenCalledWith({
      vercel_routing_opt_out_models: ['provider/model-b', 'other/model-c'],
      note: 'updated note',
    });

    const savedConfig = config({
      vercel_routing_opt_out_models: ['provider/model-b', 'other/model-c'],
      note: 'updated note',
      updated_at: '2026-12-25T00:00:00.000Z',
      updated_by: '00000000-0000-4000-8000-000000000001',
    });
    act(() => mockCapturedMutation?.onSuccess?.(savedConfig));

    expect(mockSetQueryData).toHaveBeenCalledWith(['gatewayConfig'], savedConfig);
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['gatewayConfig'] });
    expect(inputValue('routing-opt-out-models')).toBe('provider/model-b\nother/model-c');
    expect(inputValue('routing-note')).toBe('updated note');
    expect(button('Save').disabled).toBe(true);
  });

  it('preserves the active draft when saving fails', () => {
    mockQuery.data = config({
      vercel_routing_opt_out_models: ['provider/model-a'],
      note: 'initial note',
    });
    render();

    editInput('routing-opt-out-models', 'local/model');
    editInput('routing-note', 'local note');
    act(() => button('Save').click());
    expect(mockMutate).toHaveBeenCalledTimes(1);

    act(() => mockCapturedMutation?.onError?.(new Error('Save failed')));

    expect(inputValue('routing-opt-out-models')).toBe('local/model');
    expect(inputValue('routing-note')).toBe('local note');
    expect(button('Save').disabled).toBe(false);
    expect(mockSetQueryData).not.toHaveBeenCalled();
  });
});
