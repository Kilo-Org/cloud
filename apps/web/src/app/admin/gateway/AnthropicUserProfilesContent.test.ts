import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import type { AnthropicUserProfilesSettings } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import type { AnthropicUserProfilesContent as ContentComponent } from './AnthropicUserProfilesContent';

type MutationCallbacks = {
  onSuccess?: (settings: AnthropicUserProfilesSettings) => void;
  onError?: (error: { data?: { code?: string }; message: string }) => void;
};

const userId = '00000000-0000-4000-8000-000000000001';
const mockMutate = jest.fn();
const mockRefetch = jest.fn<() => Promise<{ error: Error | null }>>();
const mockInvalidateQueries = jest.fn((_options: unknown) => Promise.resolve());
const mockQuery: {
  data: AnthropicUserProfilesSettings | undefined;
  isLoading: boolean;
  error: Error | null;
  refetch: typeof mockRefetch;
} = {
  data: undefined,
  isLoading: false,
  error: null,
  refetch: mockRefetch,
};
const mockSetQueryData = jest.fn((_key: unknown, value: AnthropicUserProfilesSettings) => {
  mockQuery.data = value;
});
let mockCapturedMutation: MutationCallbacks | undefined;
let mockIsPending = false;

jest.mock('@tanstack/react-query', () => ({
  useQuery: ({ kind }: { kind: string }) => {
    if (kind === 'status') {
      return {
        data: { hashKeyConfigured: true, operatorConfigured: true },
        error: null,
      };
    }
    if (kind === 'deletions') {
      return { data: [], isLoading: false, error: null, refetch: jest.fn() };
    }
    return mockQuery;
  },
  useQueryClient: () => ({
    setQueryData: mockSetQueryData,
    invalidateQueries: mockInvalidateQueries,
  }),
  useMutation: (options: MutationCallbacks) => {
    mockCapturedMutation = options;
    return { isPending: mockIsPending, mutate: mockMutate };
  },
}));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    admin: {
      gatewayConfig: {
        getAnthropicUserProfiles: {
          queryOptions: () => ({ kind: 'config' }),
          queryKey: () => ['anthropic-user-profiles'],
        },
        getAnthropicUserProfilesStatus: {
          queryOptions: () => ({ kind: 'status' }),
        },
        listAnthropicUserProfileDeletions: {
          queryOptions: () => ({ kind: 'deletions' }),
        },
        setAnthropicUserProfiles: {
          mutationOptions: (options: MutationCallbacks) => options,
        },
      },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock('next/link', () => ({
  __esModule: true,
  default: (props: React.ComponentProps<'a'>) => createElement('a', props),
}));

function settings(
  overrides: Partial<AnthropicUserProfilesSettings> = {}
): AnthropicUserProfilesSettings {
  return {
    revision: 2,
    enabled: false,
    start_at: null,
    opted_in_user_ids: [],
    opted_in_organization_ids: [],
    opted_out_user_ids: [],
    opted_out_organization_ids: [],
    ...overrides,
  };
}

describe('AnthropicUserProfilesContent', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let Content: typeof ContentComponent;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockCapturedMutation = undefined;
    mockIsPending = false;
    mockRefetch.mockReset();
    mockRefetch.mockResolvedValue({ error: null });
    mockQuery.isLoading = false;
    mockQuery.error = null;
    mockQuery.data = settings();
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
    ({ AnthropicUserProfilesContent: Content } = await import('./AnthropicUserProfilesContent'));
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    cleanup?.();
  });

  function render() {
    act(() => root.render(createElement(Content)));
  }

  function editTextarea(id: string, value: string) {
    const input = container.querySelector<HTMLTextAreaElement>(`#${id}`);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (!input || !setter) throw new Error(`Textarea missing: ${id}`);
    act(() => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function textareaValue(id: string) {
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

  it('shows refetched data when idle and preserves unsaved edits across refetches', () => {
    render();

    mockQuery.data = settings({ opted_in_user_ids: [userId] });
    render();
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(userId);
    expect(button('Save').disabled).toBe(true);

    editTextarea('anthropic-user-profiles-optedInUserIds', `${userId}\nlocal-id`);

    mockQuery.data = settings({
      revision: 3,
      opted_in_user_ids: ['00000000-0000-4000-8000-000000000002'],
    });
    render();
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(`${userId}\nlocal-id`);
    expect(button('Save').disabled).toBe(false);
  });

  it('submits the revision the draft started from after a background refetch', () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    mockQuery.data = settings({ revision: 5, opted_in_user_ids: ['server-id'] });
    render();

    act(() => button('Save').click());
    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 2,
        opted_in_user_ids: [userId],
      })
    );
  });

  it('clears the draft when edits revert to the saved values', () => {
    mockQuery.data = settings({ opted_in_user_ids: [userId] });
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', 'local-id');
    expect(button('Save').disabled).toBe(false);
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    expect(button('Save').disabled).toBe(true);
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('clears the draft and conflict error when discarding edits and reloading', async () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() =>
      mockCapturedMutation?.onError?.({
        data: { code: 'CONFLICT' },
        message: 'Settings changed in another session',
      })
    );
    expect(container.textContent).toContain('Settings changed in another session');
    expect(button('Save').disabled).toBe(false);

    await act(async () => {
      button('Discard my edits and reload').click();
    });
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Settings changed in another session');
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe('');
    expect(button('Save').disabled).toBe(true);
  });

  it('keeps the draft and conflict banner when discarding edits fails to reload', async () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() =>
      mockCapturedMutation?.onError?.({
        data: { code: 'CONFLICT' },
        message: 'Settings changed in another session',
      })
    );
    mockRefetch.mockResolvedValueOnce({ error: new Error('Network unavailable') });

    await act(async () => {
      button('Discard my edits and reload').click();
    });

    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Settings changed in another session');
    expect(container.textContent).toContain('Could not reload settings: Network unavailable');
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(userId);
    expect(button('Save').disabled).toBe(false);
  });

  it('disables the editable fields while a save is in flight', () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    mockIsPending = true;
    render();

    expect(
      container.querySelector<HTMLTextAreaElement>('#anthropic-user-profiles-optedInUserIds')
        ?.disabled
    ).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('#anthropic-user-profiles-start-at')?.disabled
    ).toBe(true);
  });

  it('disables editing and ignores edits while a discard reload is in flight', async () => {
    mockQuery.data = settings({ start_at: '2026-01-01T00:00:00.000Z' });
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() =>
      mockCapturedMutation?.onError?.({
        data: { code: 'CONFLICT' },
        message: 'Settings changed in another session',
      })
    );
    expect(button('Clear').disabled).toBe(false);

    let resolveReload!: (result: { error: Error | null }) => void;
    mockRefetch.mockImplementationOnce(
      () =>
        new Promise<{ error: Error | null }>(resolve => {
          resolveReload = resolve;
        })
    );
    await act(async () => {
      button('Discard my edits and reload').click();
    });

    expect(button('Reloading...').disabled).toBe(true);
    expect(button('Clear').disabled).toBe(true);
    expect(button('Save').disabled).toBe(true);
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '#anthropic-user-profiles-optedInUserIds'
    );
    expect(textarea?.disabled).toBe(true);
    expect(
      container.querySelector<HTMLInputElement>('#anthropic-user-profiles-start-at')?.disabled
    ).toBe(true);

    editTextarea('anthropic-user-profiles-optedInUserIds', 'edit-during-reload');
    await act(async () => {
      resolveReload({ error: null });
      await Promise.resolve();
    });

    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe('');
    expect(container.textContent).not.toContain('Settings changed in another session');
  });

  it('keeps the conflict banner when a discard reload fails after an attempted edit', async () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() =>
      mockCapturedMutation?.onError?.({
        data: { code: 'CONFLICT' },
        message: 'Settings changed in another session',
      })
    );

    let resolveReload!: (result: { error: Error | null }) => void;
    mockRefetch.mockImplementationOnce(
      () =>
        new Promise<{ error: Error | null }>(resolve => {
          resolveReload = resolve;
        })
    );
    await act(async () => {
      button('Discard my edits and reload').click();
    });

    editTextarea('anthropic-user-profiles-optedInUserIds', 'edit-during-reload');
    await act(async () => {
      resolveReload({ error: new Error('Network unavailable') });
      await Promise.resolve();
    });

    expect(container.textContent).toContain('Settings changed in another session');
    expect(container.textContent).toContain('Could not reload settings: Network unavailable');
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(userId);
  });

  it('updates the query cache with the saved settings and clears the draft on success', () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() => button('Save').click());
    expect(mockMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        revision: 2,
        opted_in_user_ids: [userId],
      })
    );

    const saved = settings({ revision: 3, opted_in_user_ids: [userId] });
    act(() => mockCapturedMutation?.onSuccess?.(saved));

    expect(mockSetQueryData).toHaveBeenCalledWith(['anthropic-user-profiles'], saved);
    expect(mockSetQueryData.mock.invocationCallOrder[0]).toBeLessThan(
      mockInvalidateQueries.mock.invocationCallOrder[0]
    );
    expect(mockInvalidateQueries).toHaveBeenCalledWith({ queryKey: ['anthropic-user-profiles'] });
    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(userId);
    expect(button('Save').disabled).toBe(true);
  });

  it('preserves the active draft when saving fails', () => {
    render();
    editTextarea('anthropic-user-profiles-optedInUserIds', userId);
    act(() => button('Save').click());
    act(() =>
      mockCapturedMutation?.onError?.({
        message: 'Save failed',
      })
    );

    expect(textareaValue('anthropic-user-profiles-optedInUserIds')).toBe(userId);
    expect(button('Save').disabled).toBe(false);
    expect(mockSetQueryData).not.toHaveBeenCalled();
  });
});
