import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { BlockBlacklistedDomainsBackfillResponse } from '@/lib/abuse/block-blacklisted-domains';

jest.mock('@/lib/admin/admin-fetch', () => ({ adminFetch: jest.fn() }));

type MutationOptions = {
  onSuccess?: (data: BlockBlacklistedDomainsBackfillResponse) => void;
};
let mockMutationOptions: MutationOptions = {};

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: { unblocked: 10 }, isLoading: false }),
  useMutation: (options: MutationOptions) => {
    mockMutationOptions = options;
    return { isError: false, error: null, isPending: false, mutate: jest.fn() };
  },
  useQueryClient: () => ({ invalidateQueries: jest.fn() }),
}));

async function withBackfill(
  run: (
    container: HTMLElement,
    applyBatch: (data: BlockBlacklistedDomainsBackfillResponse) => Promise<void>
  ) => Promise<void>
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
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
  try {
    const { createRoot } = await import('react-dom/client');
    const { BlockBlacklistedDomainsBackfill } = await import('./BlockBlacklistedDomainsBackfill');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing root');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(BlockBlacklistedDomainsBackfill));
      });
      await run(container, async data => {
        await act(async () => {
          mockMutationOptions.onSuccess?.(data);
        });
      });
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

it('shows unconfirmed closures per receiver and keeps them after a clean batch', async () => {
  await withBackfill(async (container, applyBatch) => {
    await applyBatch({
      processed: 10,
      remaining: true,
      unconfirmedClosures: { 'session-ingest': 2, 'event-service': 1 },
    });
    expect(container.textContent).toContain('Socket closures unconfirmed');
    expect(container.textContent).toContain(
      'Account blocks with unconfirmed socket closures during this page visit, by service: session-ingest (2), event-service (1).'
    );

    await applyBatch({
      processed: 5,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(container.textContent).toContain('blocked 5 users');
    expect(container.textContent).toContain(
      'Account blocks with unconfirmed socket closures during this page visit, by service: session-ingest (2), event-service (1).'
    );
  });
});

it('shows no warning when every receiver confirms its closures', async () => {
  await withBackfill(async (container, applyBatch) => {
    await applyBatch({
      processed: 10,
      remaining: false,
      unconfirmedClosures: { 'session-ingest': 0, 'event-service': 0 },
    });
    expect(container.textContent).toContain('blocked 10 users');
    expect(container.textContent).not.toContain('Socket closures unconfirmed');
  });
});
