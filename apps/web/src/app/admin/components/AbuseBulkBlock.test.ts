import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps, type ReactNode } from 'react';
import type { BulkBlockResponse } from '@/lib/abuse/bulkBlock';

const mockAdminFetch = jest.fn<Promise<Response>, [string, RequestInit]>();
jest.mock('@/lib/admin/admin-fetch', () => ({
  adminFetch: (url: string, init: RequestInit) => mockAdminFetch(url, init),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));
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

async function withForm(run: (container: HTMLElement) => Promise<void>) {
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
  jest.useFakeTimers();
  try {
    // React DOM probes for input events when loaded, so install the test DOM first.
    const { createRoot } = await import('react-dom/client');
    const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
    const { AbuseBulkBlock } = await import('./AbuseBulkBlock');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing form root');
    const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(QueryClientProvider, { client }, createElement(AbuseBulkBlock)));
      });
      await run(container);
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  } finally {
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
  mockAdminFetch.mockReset().mockResolvedValueOnce(
    Response.json({
      success: true,
      updatedCount: 0,
      alreadyBlockedCount: 0,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    })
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
      Response.json({
        success: true,
        updatedCount: 1,
        alreadyBlockedCount: 1,
        skippedCount: 0,
        unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
      })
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
    expect(container.textContent).not.toContain('Socket closures unconfirmed');
  });
});

it('shows unconfirmed closures by receiver apart from the committed count', async () => {
  mockAdminFetch.mockReset().mockResolvedValueOnce(
    Response.json({
      success: true,
      updatedCount: 2,
      alreadyBlockedCount: 0,
      skippedCount: 0,
      unconfirmedClosures: { 'session-ingest': 1, 'event-service': 2 },
    })
  );

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-1\nuser-2');
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    expect(container.textContent).toContain('Updated 2 users');
    expect(container.textContent).toContain('Socket closures unconfirmed');
    expect(container.textContent).toContain('session-ingest (1), event-service (2)');
    expect(container.textContent).toContain('some sessions may still be open');
  });
});

it('shows unconfirmed closures when a batch outcome is unknown', async () => {
  mockAdminFetch.mockReset().mockResolvedValueOnce(
    Response.json(
      {
        success: false,
        error: 'Confirmed 1000 blocks. Batch outcome unknown; re-check and resubmit the IDs shown.',
        foundIds: ['user-1000', 'user-1001'],
        batchFailure: {
          code: 'batch_outcome_unknown',
          committedCount: 1000,
          batchSize: 2,
          unconfirmedClosures: { 'session-ingest': 1, 'event-service': 0 },
        },
      },
      { status: 500 }
    )
  );

  await withForm(async container => {
    const ids = container.querySelector<HTMLTextAreaElement>('textarea#ids');
    const reason = container.querySelector<HTMLInputElement>('input#reason');
    const button = container.querySelector<HTMLButtonElement>('button');
    if (!ids || !reason || !button) throw new Error('Missing bulk block form controls');
    await act(async () => {
      setInput(ids, 'user-0\nuser-1');
      setInput(reason, 'test reason');
    });
    await clickAndFlush(button);

    expect(container.textContent).toContain('Confirmed 1000 blocks');
    expect(container.textContent).toContain('Socket closures unconfirmed');
    expect(container.textContent).toContain('session-ingest (1)');
    expect(container.textContent).not.toContain('event-service (0)');
  });
});
