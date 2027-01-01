import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { BulkBlockResponse } from '@/lib/abuse/bulkBlock';

const mockAdminFetch = jest.fn<Promise<Response>, [string, RequestInit]>();
jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init: RequestInit) => mockAdminFetch(url, init),
}));
const mockSearchParams: { current: URLSearchParams } = { current: new URLSearchParams() };
const mockTrpcValue: { current: unknown } = { current: null };
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => mockSearchParams.current,
}));
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpcValue.current }));
jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children: ReactNode }) => children,
  TabsContent: ({ children }: { children: ReactNode }) => children,
  TabsList: () => null,
  TabsTrigger: () => null,
}));
// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => ({
  Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
    createElement('input', { ...props, onInput: onChange }),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) =>
    createElement('textarea', { ...props, onInput: onChange }),
}));

async function withForm(
  run: (
    container: HTMLElement,
    updateSearchParams: (next: URLSearchParams) => Promise<void>,
    client: QueryClient,
    unmount: () => Promise<void>
  ) => Promise<void>,
  searchParams: URLSearchParams = new URLSearchParams()
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  document.oninput = null;
  Object.defineProperty(window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.textContent;
    },
    set(this: HTMLTextAreaElement, value: string) {
      this.textContent = value;
    },
  });
  const globals = {
    window,
    self: window,
    React,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const previousSearchParams = mockSearchParams.current;
  mockSearchParams.current = searchParams;
  jest.useFakeTimers();
  try {
    // React DOM probes for input events when loaded, so install the test DOM first.
    const { createRoot } = await import('react-dom/client');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AbuseBulkBlock } = await import('./AbuseBulkBlock');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing form root');
    const client = new QueryClient({
      defaultOptions: { mutations: { gcTime: Infinity }, queries: { retry: false } },
    });
    const root = createRoot(container);
    const render = () =>
      root.render(createElement(QueryClientProvider, { client }, createElement(AbuseBulkBlock)));
    const updateSearchParams = async (next: URLSearchParams) => {
      mockSearchParams.current = next;
      await act(async () => {
        render();
      });
    };
    let unmounted = false;
    const unmount = async () => {
      if (unmounted) return;
      unmounted = true;
      await act(async () => root.unmount());
    };
    try {
      await act(async () => {
        render();
      });
      await run(container, updateSearchParams, client, unmount);
    } finally {
      await unmount();
      client.clear();
    }
  } finally {
    mockSearchParams.current = previousSearchParams;
    jest.useRealTimers();
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function setInput(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

async function clickAndFlush(button: HTMLButtonElement) {
  await act(async () => {
    button.click();
    await jest.runAllTimersAsync();
  });
}

it('refuses 3,000 IDs without submitting or changing the input', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ success: true, updatedCount: 0, alreadyBlockedCount: 0, skippedCount: 0 })
    );
  const pastedIds = Array.from({ length: 3000 }, (_, index) => `user-${index}`).join('\n');

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, pastedIds);
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    expect(button.disabled).toBe(true);
    expect(mockAdminFetch).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Split the list into requests of at most 2,000');
    expect(ids.value).toBe(pastedIds);
  });
});

it('resubmits only unconfirmed IDs and shows the already-blocked count', async () => {
  mockAdminFetch.mockReset();
  const submitted = Array.from({ length: 2000 }, (_, index) => `user-${index}`);
  const unconfirmed = submitted.slice(1000);
  const failure = {
    success: false,
    error: 'Batch outcome unknown; re-check and resubmit the IDs shown.',
    foundIds: unconfirmed,
    batchFailure: {
      code: 'batch_outcome_unknown',
      committedCount: 1000,
      batchSize: 1000,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    },
  } satisfies BulkBlockResponse;
  mockAdminFetch
    .mockResolvedValueOnce(Response.json(failure, { status: 500 }))
    .mockResolvedValueOnce(
      Response.json({ success: true, updatedCount: 1, alreadyBlockedCount: 1, skippedCount: 0 })
    );

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, submitted.join('\n'));
      setInput(reason, 'test reason');
    });
    expect(button.disabled).toBe(false);
    await clickAndFlush(button);
    expect(JSON.parse(String(mockAdminFetch.mock.calls[0]?.[1].body))).toEqual({
      kilo_user_emails_or_ids: submitted,
      block_reason: 'test reason',
    });
    expect(container.textContent).toContain(failure.error);
    expect(ids.value).toBe(unconfirmed.join('\n'));
    expect(button.disabled).toBe(false);
    await clickAndFlush(button);
    expect(mockAdminFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(mockAdminFetch.mock.calls[1]?.[1].body))).toEqual({
      kilo_user_emails_or_ids: unconfirmed,
      block_reason: 'test reason',
    });
    expect(container.textContent).toContain('Already blocked: 1.');
  });
});

it('renders an error payload without foundIds instead of throwing', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(Response.json({ error: 'Forbidden' }, { status: 403 }));

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1');
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    expect(container.textContent).toContain('Forbidden');
    expect(container.textContent).not.toContain('Keep only valid ids');
  });
});

it('renders a safe error for a non-JSON bulk-block response', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(new Response('gateway timeout', { status: 504 }));

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1');
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    expect(container.textContent).toContain(
      'Unexpected response from bulk-block endpoint (HTTP 504)'
    );
  });
});

it('keeps only valid ids from a failure payload', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(
      Response.json(
        { success: false, error: 'Some identifiers were not found', foundIds: ['user-2'] },
        { status: 400 }
      )
    );

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1 user-2 user-3');
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    const keepButton = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
      candidate => candidate.textContent === 'Keep only valid ids'
    );
    if (!keepButton) throw new Error('Missing keep only valid ids button');
    await clickAndFlush(keepButton);
    expect(ids.value).toBe('user-2');
  });
});

it('shows an error alert when the recent blocks query fails', async () => {
  mockTrpcValue.current = {
    admin: {
      bulkBlock: {
        recentBlocks: {
          queryOptions: () => ({
            queryKey: ['bulk-block-recent'],
            queryFn: () => Promise.reject(new Error('Recent blocks unavailable')),
          }),
          queryKey: () => ['bulk-block-recent'],
        },
        unblockRecentBlock: {
          mutationOptions: (options: Record<string, unknown>) => ({
            mutationFn: async () => ({ updatedCount: 0 }),
            ...options,
          }),
        },
      },
    },
  };

  await withForm(async container => {
    await act(async () => {
      await jest.runAllTimersAsync();
    });
    const alert = container.querySelector('[data-slot="alert"]');
    expect(alert?.textContent).toContain('Recent blocks unavailable');
    expect(alert?.className).toContain('text-destructive');
    expect(container.textContent).not.toContain('No blocked accounts found');
  }, new URLSearchParams('tab=recent'));
  mockTrpcValue.current = null;
});

it('clears bulk-block targets and results on a peer-tab sign-out notice', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ success: true, updatedCount: 2, alreadyBlockedCount: 0, skippedCount: 0 })
    );
  mockTrpcValue.current = {
    admin: {
      bulkBlock: {
        recentBlocks: {
          queryOptions: () => ({
            queryKey: ['bulk-block-recent'],
            queryFn: async () => [],
          }),
          queryKey: () => ['bulk-block-recent'],
        },
        unblockRecentBlock: {
          mutationOptions: (options: Record<string, unknown>) => ({
            mutationFn: async () => ({ updatedCount: 0 }),
            ...options,
          }),
        },
      },
    },
  };

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1 user-2');
      setInput(reason, 'private reason');
    });
    await clickAndFlush(button);
    expect(container.textContent).toContain('private reason');

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, { key: 'unrelated-key', newValue: 'value', storageArea: null });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toContain('private reason');

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: {},
      });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toContain('private reason');

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: null,
      });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toBe('');
  });
  mockTrpcValue.current = null;
});

it('drops cached recent blocks when the panel unmounts', async () => {
  mockTrpcValue.current = {
    admin: {
      bulkBlock: {
        recentBlocks: {
          queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
            queryKey: ['bulk-block-recent'],
            queryFn: async () => [
              {
                blocked_reason: 'private reason',
                date: '2026-01-01',
                blocked_by_kilo_user_id: null,
                blocked_by_email: 'admin@example.com',
                blocked_count: 2,
              },
            ],
            enabled: options?.enabled,
          }),
          queryKey: () => ['bulk-block-recent'],
        },
        unblockRecentBlock: {
          mutationOptions: (options: Record<string, unknown>) => ({
            mutationFn: async () => ({ updatedCount: 0 }),
            ...options,
          }),
        },
      },
    },
  };

  await withForm(async (container, _updateSearchParams, client, unmount) => {
    await act(async () => {
      await jest.runAllTimersAsync();
    });
    expect(container.textContent).toContain('private reason');
    expect(client.getQueryData(['bulk-block-recent'])).toHaveLength(1);

    await unmount();
    expect(client.getQueryData(['bulk-block-recent'])).toBeUndefined();
  }, new URLSearchParams('tab=recent'));
  mockTrpcValue.current = null;
});

it('clears recent blocks when a peer tab signs out while another tab is active', async () => {
  let queryCalls = 0;
  mockTrpcValue.current = {
    admin: {
      bulkBlock: {
        recentBlocks: {
          queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
            queryKey: ['bulk-block-recent'],
            queryFn: async () => {
              queryCalls += 1;
              return [
                {
                  blocked_reason: 'private reason',
                  date: '2026-01-01',
                  blocked_by_kilo_user_id: null,
                  blocked_by_email: 'admin@example.com',
                  blocked_count: 2,
                },
              ];
            },
            enabled: options?.enabled,
          }),
          queryKey: () => ['bulk-block-recent'],
        },
        unblockRecentBlock: {
          mutationOptions: (options: Record<string, unknown>) => ({
            mutationFn: async () => ({ updatedCount: 0 }),
            ...options,
          }),
        },
      },
    },
  };

  await withForm(async (container, updateSearchParams) => {
    await act(async () => {
      await jest.runAllTimersAsync();
    });
    expect(container.textContent).toContain('private reason');
    expect(queryCalls).toBe(1);

    await updateSearchParams(new URLSearchParams());
    expect(container.textContent).not.toContain('private reason');

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: null,
      });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toBe('');

    await updateSearchParams(new URLSearchParams('tab=recent'));
    expect(container.textContent).toBe('');
    await act(async () => {
      await jest.runAllTimersAsync();
    });
    expect(queryCalls).toBe(1);
  }, new URLSearchParams('tab=recent'));
  mockTrpcValue.current = null;
});

it('clears recent blocks and does not refetch after a peer-tab sign-out notice', async () => {
  let queryCalls = 0;
  mockTrpcValue.current = {
    admin: {
      bulkBlock: {
        recentBlocks: {
          queryOptions: (_input: unknown, options?: { enabled?: boolean }) => ({
            queryKey: ['bulk-block-recent'],
            queryFn: async () => {
              queryCalls += 1;
              return [
                {
                  blocked_reason: 'private reason',
                  date: '2026-01-01',
                  blocked_by_kilo_user_id: null,
                  blocked_by_email: 'admin@example.com',
                  blocked_count: 2,
                },
              ];
            },
            enabled: options?.enabled,
          }),
          queryKey: () => ['bulk-block-recent'],
        },
        unblockRecentBlock: {
          mutationOptions: (options: Record<string, unknown>) => ({
            mutationFn: async () => ({ updatedCount: 0 }),
            ...options,
          }),
        },
      },
    },
  };

  await withForm(async container => {
    await act(async () => {
      await jest.runAllTimersAsync();
    });
    expect(container.textContent).toContain('private reason');
    expect(queryCalls).toBe(1);

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, { key: 'unrelated-key', newValue: 'value', storageArea: null });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toContain('private reason');

    await act(async () => {
      const event = new Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' }, timestamp: 1 }),
        storageArea: null,
      });
      window.dispatchEvent(event);
    });
    expect(container.textContent).toBe('');

    await act(async () => {
      await jest.runAllTimersAsync();
    });
    expect(queryCalls).toBe(1);
  }, new URLSearchParams('tab=recent'));
  mockTrpcValue.current = null;
});

it('keeps the submitted reason in the success confirmation after the input changes', async () => {
  mockAdminFetch
    .mockReset()
    .mockResolvedValueOnce(
      Response.json({ success: true, updatedCount: 2, alreadyBlockedCount: 0, skippedCount: 0 })
    );

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1 user-2');
      setInput(reason, '  submitted reason  ');
    });
    await clickAndFlush(button);
    expect(container.textContent).toContain('reason “submitted reason”');
    await act(async () => {
      setInput(reason, 'edited after submit');
    });
    expect(container.textContent).toContain('reason “submitted reason”');
    expect(container.textContent).not.toContain('edited after submit');
  });
});
