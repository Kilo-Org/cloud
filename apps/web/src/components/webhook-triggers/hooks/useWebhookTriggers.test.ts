import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import type {
  useInvokeWebhookTrigger as UseInvokeWebhookTrigger,
  useWebhookTriggers as UseWebhookTriggers,
} from './useWebhookTriggers';
import {
  UtsBrowserStatusContext,
  type UtsBrowserStatus,
} from '@/components/auth/uts-browser-status-context';
import type { ClientUser } from '@/lib/user/client-user';

const mutationFn = jest.fn();
const mutationOptions = jest.fn((options: Record<string, unknown>) => ({ ...options, mutationFn }));
const queryKey = jest.fn((input: unknown) => ['webhookTriggers', 'listRequests', input]);
const summaryQueryKey = jest.fn((input: unknown) => [
  'webhookTriggers',
  'listRequestSummaries',
  input,
]);
const listQueryFn = jest.fn(async () => [] as unknown[]);
const listQueryOptions = jest.fn((input: Record<string, unknown>) => ({
  queryKey: [['webhookTriggers', 'list'], { input, type: 'query' }] as const,
  queryFn: () => listQueryFn(),
}));
const listQueryKey = jest.fn((input?: unknown) =>
  input === undefined
    ? ([['webhookTriggers', 'list'], { type: 'query' }] as const)
    : ([['webhookTriggers', 'list'], { input, type: 'query' }] as const)
);

const VIEWER_A = {
  id: 'u1',
  google_user_name: 'Person A',
  google_user_email: 'person@example.com',
} as unknown as ClientUser;
const VIEWER_B = {
  id: 'u2',
  google_user_name: 'Person B',
  google_user_email: 'other@example.com',
} as unknown as ClientUser;

function authenticatedStatus(overrides: Partial<UtsBrowserStatus> = {}): UtsBrowserStatus {
  return {
    status: 'authenticated',
    family: 'uts',
    isNewUser: false,
    viewerAttempt: 'attempt-1',
    checkSettled: true,
    seedRetired: true,
    viewerRetained: true,
    identityReset: 0,
    viewerSession: 'uts:2026-12-27T00:00:00.000Z',
    viewerUser: VIEWER_A,
    ...overrides,
  };
}

function withStatus(status: UtsBrowserStatus, child: React.ReactNode) {
  return createElement(UtsBrowserStatusContext.Provider, { value: status }, child);
}

async function waitFor(predicate: () => boolean, what: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
  throw new Error(`Did not reach ${what}`);
}

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    webhookTriggers: {
      list: { queryOptions: listQueryOptions, queryKey: listQueryKey },
      delete: { mutationOptions },
      invoke: { mutationOptions },
      listRequests: { queryKey },
      listRequestSummaries: { queryKey: summaryQueryKey },
    },
  }),
}));
jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    window: parsed.window as unknown as Window & typeof globalThis,
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let useInvokeWebhookTrigger!: typeof UseInvokeWebhookTrigger;
let useWebhookTriggers!: typeof UseWebhookTriggers;

beforeAll(async () => {
  ({ useInvokeWebhookTrigger, useWebhookTriggers } = await import('./useWebhookTriggers'));
});

describe('useInvokeWebhookTrigger', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    mutationFn.mockReset();
    mutationOptions.mockClear();
    queryKey.mockClear();
    summaryQueryKey.mockClear();
    listQueryFn.mockReset();
    listQueryFn.mockResolvedValue([]);
    listQueryOptions.mockClear();
    listQueryKey.mockClear();
  });

  it('requests editability so the list receives server-derived canRun values', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    function Harness() {
      useWebhookTriggers('00000000-0000-4000-8000-000000000001');
      return null;
    }

    act(() =>
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          withStatus(authenticatedStatus(), createElement(Harness))
        )
      )
    );

    expect(listQueryOptions).toHaveBeenCalledWith({
      organizationId: '00000000-0000-4000-8000-000000000001',
      withEditability: true,
    });
  });

  it('keys list cache entries by viewer identity and session', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a' }]);

    function Harness() {
      const { triggers } = useWebhookTriggers();
      return createElement('p', { 'data-testid': 'triggers' }, JSON.stringify(triggers));
    }

    const renderWith = async (status: UtsBrowserStatus) => {
      await act(async () => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            withStatus(status, createElement(Harness))
          )
        );
      });
    };
    const listed = () => dom.container.querySelector('[data-testid="triggers"]')?.textContent ?? '';

    await renderWith(authenticatedStatus());
    await waitFor(() => listed() === JSON.stringify([{ triggerId: 'viewer-a' }]), 'viewer A list');

    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-b' }]);
    await renderWith(
      authenticatedStatus({
        viewerAttempt: 'attempt-2',
        viewerSession: 'uts:2026-12-28T00:00:00.000Z',
        viewerUser: VIEWER_B,
      })
    );
    await waitFor(() => listed() === JSON.stringify([{ triggerId: 'viewer-b' }]), 'viewer B list');

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map(query => query.queryKey);
    expect(keys).toContainEqual([
      ['webhookTriggers', 'list'],
      {
        input: { organizationId: undefined, withEditability: true },
        type: 'query',
        webhookTriggerScope: {
          viewerId: 'u1',
          viewerSession: 'uts:2026-12-27T00:00:00.000Z',
          identityReset: 0,
        },
      },
    ]);
    expect(keys).toContainEqual([
      ['webhookTriggers', 'list'],
      {
        input: { organizationId: undefined, withEditability: true },
        type: 'query',
        webhookTriggerScope: {
          viewerId: 'u2',
          viewerSession: 'uts:2026-12-28T00:00:00.000Z',
          identityReset: 0,
        },
      },
    ]);
  });

  it('retires the active viewer and drops cached list entries on a peer sign-out notice', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a' }]);

    function Harness() {
      const { triggers } = useWebhookTriggers();
      return createElement('p', { 'data-testid': 'triggers' }, JSON.stringify(triggers));
    }

    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          withStatus(authenticatedStatus(), createElement(Harness))
        )
      );
    });
    const listed = () => dom.container.querySelector('[data-testid="triggers"]')?.textContent ?? '';
    await waitFor(() => listed() === JSON.stringify([{ triggerId: 'viewer-a' }]), 'viewer A list');

    const scopedKey = [
      ['webhookTriggers', 'list'],
      {
        input: { organizationId: undefined, withEditability: true },
        type: 'query',
        webhookTriggerScope: {
          viewerId: 'u1',
          viewerSession: 'uts:2026-12-27T00:00:00.000Z',
          identityReset: 0,
        },
      },
    ];
    expect(queryClient.getQueryData(scopedKey)).toEqual([{ triggerId: 'viewer-a' }]);

    const win = dom.window;
    const event = new win.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({
        event: 'session',
        data: { trigger: 'signout' },
        timestamp: 1764331200,
      }),
      storageArea: null,
    });
    await act(async () => {
      win.dispatchEvent(event);
    });

    expect(queryClient.getQueryData(scopedKey)).toBeUndefined();
    await waitFor(() => listed() === '[]', 'retired trigger list');
    expect(listQueryFn).toHaveBeenCalledTimes(1);
  });

  it('retires the current identity on peer sign-out notices and resumes for a newer identity', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a' }]);

    function Harness() {
      const { triggers } = useWebhookTriggers();
      return createElement('p', { 'data-testid': 'triggers' }, JSON.stringify(triggers));
    }

    const renderWith = async (status: UtsBrowserStatus) => {
      await act(async () => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            withStatus(status, createElement(Harness))
          )
        );
      });
    };
    const listed = () => dom.container.querySelector('[data-testid="triggers"]')?.textContent ?? '';

    await renderWith(authenticatedStatus());
    await waitFor(() => listed() === JSON.stringify([{ triggerId: 'viewer-a' }]), 'viewer A list');

    const win = dom.window;
    const dispatchPeerSignOut = async () => {
      const event = new win.Event('storage');
      Object.assign(event, {
        key: 'nextauth.message',
        newValue: JSON.stringify({
          event: 'session',
          data: { trigger: 'signout' },
          timestamp: 1764331200,
        }),
        storageArea: null,
      });
      await act(async () => {
        win.dispatchEvent(event);
      });
    };

    await dispatchPeerSignOut();
    await dispatchPeerSignOut();
    await waitFor(() => listed() === '[]', 'retired trigger list');
    expect(listQueryFn).toHaveBeenCalledTimes(1);

    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a-next' }]);
    await renderWith(authenticatedStatus({ identityReset: 1 }));
    await waitFor(
      () => listed() === JSON.stringify([{ triggerId: 'viewer-a-next' }]),
      'refreshed trigger list'
    );
    expect(listQueryFn).toHaveBeenCalledTimes(2);
  });

  it('resumes the same viewer and session after a peer sign-out notice once authentication settles', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a' }]);

    function Harness() {
      const { triggers } = useWebhookTriggers();
      return createElement('p', { 'data-testid': 'triggers' }, JSON.stringify(triggers));
    }

    const renderWith = async (status: UtsBrowserStatus) => {
      await act(async () => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            withStatus(status, createElement(Harness))
          )
        );
      });
    };
    const listed = () => dom.container.querySelector('[data-testid="triggers"]')?.textContent ?? '';

    await renderWith(authenticatedStatus());
    await waitFor(() => listed() === JSON.stringify([{ triggerId: 'viewer-a' }]), 'viewer A list');

    const win = dom.window;
    const event = new win.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({
        event: 'session',
        data: { trigger: 'signout' },
        timestamp: 1764331200,
      }),
      storageArea: null,
    });
    await act(async () => {
      win.dispatchEvent(event);
    });
    await waitFor(() => listed() === '[]', 'retired trigger list');

    await renderWith(
      authenticatedStatus({ status: 'loading', viewerUser: undefined, viewerSession: null })
    );
    listQueryFn.mockResolvedValue([{ triggerId: 'viewer-a-restored' }]);
    await renderWith(authenticatedStatus());
    await waitFor(
      () => listed() === JSON.stringify([{ triggerId: 'viewer-a-restored' }]),
      'restored trigger list'
    );
    expect(listQueryFn).toHaveBeenCalledTimes(2);
  });

  it('loads without a provider and reports loading while identity is unresolved', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    listQueryFn.mockResolvedValue([{ triggerId: 'standalone' }]);
    let listApi: ReturnType<typeof UseWebhookTriggers> | undefined;

    function Harness() {
      listApi = useWebhookTriggers();
      return null;
    }

    await act(async () => {
      root?.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Harness))
      );
    });
    await waitFor(
      () => listApi?.triggers[0]?.triggerId === 'standalone',
      'standalone list request'
    );
    expect(listQueryFn).toHaveBeenCalledTimes(1);
    expect(listApi?.triggers).toEqual([{ triggerId: 'standalone' }]);

    const renderWith = async (status: UtsBrowserStatus) => {
      await act(async () => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            withStatus(status, createElement(Harness))
          )
        );
      });
    };

    await renderWith(authenticatedStatus({ status: 'loading', viewerUser: undefined }));
    expect(listApi).toMatchObject({ isLoading: true, triggers: [] });

    await renderWith(
      authenticatedStatus({ viewerRetained: false, viewerUser: undefined, viewerSession: null })
    );
    expect(listApi).toMatchObject({ isLoading: true, triggers: [] });

    await renderWith(
      authenticatedStatus({ status: 'unauthenticated', viewerUser: undefined, viewerSession: null })
    );
    expect(listApi).toMatchObject({ isLoading: false, triggers: [] });
  });

  it('fails closed without an active authenticated viewer', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    let listApi: ReturnType<typeof UseWebhookTriggers> | undefined;
    let invokeApi: ReturnType<typeof UseInvokeWebhookTrigger> | undefined;

    function Harness() {
      listApi = useWebhookTriggers('00000000-0000-4000-8000-000000000001');
      invokeApi = useInvokeWebhookTrigger('00000000-0000-4000-8000-000000000001');
      return null;
    }

    await act(async () => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          withStatus(
            authenticatedStatus({
              status: 'unauthenticated',
              viewerSession: null,
              viewerUser: undefined,
            }),
            createElement(Harness)
          )
        )
      );
    });

    await act(async () => {
      await listApi?.refetch();
      listApi?.deleteTrigger('saved-trigger-id');
      await invokeApi?.invokeTrigger('saved-trigger-id');
    });

    expect(listQueryFn).not.toHaveBeenCalled();
    expect(mutationFn).not.toHaveBeenCalled();
    expect(listApi?.triggers).toEqual([]);
    expect(listApi?.isError).toBe(false);
    expect(listApi?.error).toBeNull();
  });

  it('suppresses immediate repeats and resets after an error while invalidating every request-list limit', async () => {
    let rejectInvocation: (error: Error) => void = () => undefined;
    mutationFn.mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInvocation = reject;
        })
    );
    const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const invalidateQueries = jest.spyOn(queryClient, 'invalidateQueries');
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);

    function Harness() {
      const { invokeTrigger, isInvoking, invokingTriggerId } = useInvokeWebhookTrigger(
        '00000000-0000-4000-8000-000000000001'
      );
      return createElement(
        'button',
        { onClick: () => void invokeTrigger('saved-trigger-id').catch(() => undefined) },
        `${isInvoking}:${invokingTriggerId ?? ''}`
      );
    }

    act(() =>
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          withStatus(authenticatedStatus(), createElement(Harness))
        )
      )
    );
    const button = dom.container.querySelector('button');
    if (!button) throw new Error('invoke button missing');
    await act(async () => {
      button.click();
      button.click();
      await Promise.resolve();
    });
    expect(mutationFn).toHaveBeenCalledTimes(1);
    expect(mutationFn.mock.calls[0]?.[0]).toEqual({
      triggerId: 'saved-trigger-id',
      organizationId: '00000000-0000-4000-8000-000000000001',
    });
    expect(queryClient.getMutationCache().getAll()[0]?.options.retry).toBe(false);

    await act(async () => rejectInvocation(new Error('failed')));
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        'webhookTriggers',
        'listRequests',
        { triggerId: 'saved-trigger-id', organizationId: '00000000-0000-4000-8000-000000000001' },
      ],
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: [
        'webhookTriggers',
        'listRequestSummaries',
        { triggerId: 'saved-trigger-id', organizationId: '00000000-0000-4000-8000-000000000001' },
      ],
    });

    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    expect(mutationFn).toHaveBeenCalledTimes(2);
  });
});
