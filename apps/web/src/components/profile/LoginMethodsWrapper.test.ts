import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  IsRestoringProvider,
  QueryClient,
  QueryClientProvider,
  environmentManager,
} from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { stepUpRequirementFromError } from '@/components/admin/step-up/step-up-error';
import type { LoginMethodsWrapper as LoginMethodsWrapperComponent } from './LoginMethodsWrapper';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type QueryOptionsInput = {
  trpc?: { context?: { skipBatch?: boolean } };
  retry?: (failureCount: number, error: unknown) => boolean;
  retryDelay?: (failureCount: number, error: unknown) => number;
};

const mockGetAuthProviders = jest.fn<() => Promise<unknown>>();
const mockGetAuthProvidersQueryOptions = jest.fn(
  (_input: unknown, options?: QueryOptionsInput) => ({
    queryKey: ['user', 'getAuthProviders'],
    queryFn: () => mockGetAuthProviders(),
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    ...(options?.retryDelay !== undefined ? { retryDelay: options.retryDelay } : {}),
  })
);
const mockTrpc = {
  user: {
    getAuthProviders: { queryOptions: mockGetAuthProvidersQueryOptions },
  },
};

const mockLoginMethodsCard = jest.fn(({ providers }: { providers: { provider: string }[] }) =>
  React.createElement(
    'div',
    { 'data-testid': 'login-methods-card' },
    providers.map(provider => provider.provider).join(',')
  )
);
const mockConnectedAccountsCard = jest.fn(() =>
  React.createElement('div', { 'data-testid': 'connected-accounts-card' })
);
const mockPasskeysCard = jest.fn(() =>
  React.createElement('div', { 'data-testid': 'passkeys-card' })
);
const mockDiscordGuildStatus = jest.fn(() =>
  React.createElement('div', { 'data-testid': 'discord-guild-status' })
);
const mockCardLoadFailure = jest.fn(
  ({ title, description, onRetry }: { title: string; description: string; onRetry: () => void }) =>
    React.createElement(
      'div',
      { 'data-testid': 'card-load-failure' },
      React.createElement('p', null, title),
      React.createElement('p', null, description),
      React.createElement('button', { onClick: onRetry }, 'Try again')
    )
);

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));
jest.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock('./LoginMethodsCard', () => ({
  LoginMethodsCard: mockLoginMethodsCard,
}));
jest.mock('./ConnectedAccountsCard', () => ({
  ConnectedAccountsCard: mockConnectedAccountsCard,
}));
jest.mock('./PasskeysCard', () => ({
  PasskeysCard: mockPasskeysCard,
}));
jest.mock('./DiscordGuildStatus', () => ({
  DiscordGuildStatus: mockDiscordGuildStatus,
}));
jest.mock('@/components/CardLoadFailure', () => ({
  CardLoadFailure: mockCardLoadFailure,
}));
jest.mock('@/components/auth/AuthErrorNotification', () => ({
  AuthErrorNotification: () => null,
}));
jest.mock('./AccountLinkedSuccessHeader', () => ({
  AccountLinkedSuccessHeader: () => null,
}));
jest.mock('@/lib/auth/provider-metadata', () => ({
  AuthProviderIdSchema: { safeParse: () => ({ success: false }) },
  getProviderById: () => ({ name: 'Provider' }),
}));

const PROVIDERS = {
  providers: [
    {
      provider: 'github',
      email: 'user@example.com',
      avatar_url: '',
      hosted_domain: null,
      created_at: '2026-01-01T00:00:00.000Z',
    },
  ],
  success: true,
};

function trpcError(
  code: string,
  httpStatus: number,
  extra: Record<string, unknown> = {}
): TRPCClientError<any> {
  return new TRPCClientError('request failed', {
    result: {
      error: {
        message: 'request failed',
        code: -32000,
        data: { code, httpStatus, ...extra },
      },
    },
  } as never);
}

function networkError(): TRPCClientError<any> {
  return TRPCClientError.from(new TypeError('Failed to fetch'));
}

function httpErrorWithoutData(status: number): TRPCClientError<any> {
  return new TRPCClientError(`HTTP ${status}`, {
    meta: { response: { status } },
  } as never);
}

function trpcErrorWithRetryAfterHeader(
  code: string,
  httpStatus: number,
  retryAfter: string
): TRPCClientError<any> {
  return new TRPCClientError('request failed', {
    result: {
      error: {
        message: 'request failed',
        code: -32000,
        data: { code, httpStatus },
      },
    },
    meta: {
      response: new Response(null, {
        status: httpStatus,
        headers: { 'retry-after': retryAfter },
      }),
    },
  } as never);
}

let LoginMethodsWrapper!: typeof LoginMethodsWrapperComponent;

const isServerAtImport = environmentManager.isServer();

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const requireFromHere = createRequire(__filename);
  let linkedom: LinkedomModule;
  try {
    linkedom = requireFromHere('linkedom') as LinkedomModule;
  } catch {
    linkedom = requireFromHere(
      '../../../../node_modules/.pnpm/linkedom@0.18.12/node_modules/linkedom'
    ) as LinkedomModule;
  }

  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  const names = [
    'window',
    'document',
    'HTMLElement',
    'HTMLInputElement',
    'Element',
    'Node',
    'Text',
    'Comment',
    'DocumentFragment',
    'Document',
    'SVGElement',
    'Event',
    'CustomEvent',
    'navigator',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ];
  for (const name of names) previous.set(name, globals[name]);
  Object.assign(globals, {
    window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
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
  });

  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

type Mounted = {
  container: HTMLElement;
  root: Root;
  client: QueryClient;
  cleanup: () => void;
};

let mounted: Mounted | undefined;

function mountWrapper(): Mounted {
  const dom = installDom();
  environmentManager.setIsServer(() => false);
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 0,
        // Same global default as apps/web/src/components/Providers.tsx.
        retry: (failureCount, error) =>
          stepUpRequirementFromError(error) === null && failureCount < 1,
      },
    },
  });
  let root!: Root;
  act(() => {
    root = createRoot(dom.container);
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(LoginMethodsWrapper, { primaryEmail: 'user@example.com' })
      )
    );
  });
  return {
    container: dom.container,
    root,
    client,
    cleanup: () => {
      act(() => root.unmount());
      client.clear();
      dom.cleanup();
    },
  };
}

function button(container: ParentNode, text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find(
    candidate => candidate.textContent?.trim() === text
  );
  if (!found) throw new Error(`button not found: ${text}`);
  return found as HTMLButtonElement;
}

function renderStatic(client: QueryClient, restoring = false): string {
  return renderToStaticMarkup(
    createElement(
      IsRestoringProvider,
      { value: restoring },
      createElement(
        QueryClientProvider,
        { client },
        createElement(LoginMethodsWrapper, { primaryEmail: 'user@example.com' })
      )
    )
  );
}

async function tick(ms = 0) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function drain() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  await tick(1);
  await tick(1);
}

beforeAll(async () => {
  ({ LoginMethodsWrapper } = await import('./LoginMethodsWrapper'));
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  environmentManager.setIsServer(() => isServerAtImport);
  mockGetAuthProviders.mockResolvedValue(PROVIDERS);
});

afterEach(() => {
  mounted?.cleanup();
  mounted = undefined;
  environmentManager.setIsServer(() => isServerAtImport);
  jest.useRealTimers();
});

describe('LoginMethodsWrapper', () => {
  it('loads sign-in methods unbatched with bounded transient retries', async () => {
    mounted = mountWrapper();
    await tick(0);

    const options = mockGetAuthProvidersQueryOptions.mock.calls[0]?.[1];
    expect(options?.trpc).toEqual({ context: { skipBatch: true } });
    if (!options?.retry || !options.retryDelay) {
      throw new Error('expected retry and retryDelay query options');
    }

    expect(options.retry(0, trpcError('SERVICE_UNAVAILABLE', 503))).toBe(true);
    expect(options.retry(2, trpcError('INTERNAL_SERVER_ERROR', 500))).toBe(true);
    expect(options.retry(0, trpcError('TOO_MANY_REQUESTS', 429))).toBe(true);
    expect(options.retry(0, trpcError('TIMEOUT', 408))).toBe(true);
    expect(options.retry(0, trpcError('BAD_GATEWAY', 502))).toBe(true);
    expect(options.retry(0, trpcError('GATEWAY_TIMEOUT', 504))).toBe(true);
    expect(options.retry(0, networkError())).toBe(true);
    expect(options.retry(0, httpErrorWithoutData(502))).toBe(true);
    expect(options.retry(0, httpErrorWithoutData(403))).toBe(false);
    expect(options.retry(3, trpcError('SERVICE_UNAVAILABLE', 503))).toBe(false);
    expect(options.retry(0, trpcError('UNAUTHORIZED', 401))).toBe(false);
    expect(options.retry(0, trpcError('FORBIDDEN', 403))).toBe(false);
    expect(options.retry(0, trpcError('BAD_REQUEST', 400))).toBe(false);
    expect(options.retry(0, trpcError('NOT_FOUND', 404))).toBe(false);
    expect(options.retry(0, trpcError('CONFLICT', 409))).toBe(false);
    expect(
      options.retry(0, trpcError('FORBIDDEN', 403, { stepUp: { code: 'REAUTH_REQUIRED' } }))
    ).toBe(false);

    expect(options.retryDelay(0, trpcError('SERVICE_UNAVAILABLE', 503))).toBe(1_000);
    expect(options.retryDelay(1, trpcError('SERVICE_UNAVAILABLE', 503))).toBe(2_000);
    expect(options.retryDelay(2, trpcError('SERVICE_UNAVAILABLE', 503))).toBe(4_000);
    expect(
      options.retryDelay(0, trpcError('TOO_MANY_REQUESTS', 429, { retryAfterSeconds: 2 }))
    ).toBe(2_000);
    expect(
      options.retryDelay(0, trpcError('TOO_MANY_REQUESTS', 429, { retryAfterSeconds: 30 }))
    ).toBe(5_000);
    expect(
      options.retryDelay(0, trpcErrorWithRetryAfterHeader('SERVICE_UNAVAILABLE', 503, '2'))
    ).toBe(2_000);
    expect(
      options.retryDelay(0, trpcErrorWithRetryAfterHeader('SERVICE_UNAVAILABLE', 503, '7'))
    ).toBe(5_000);
    expect(
      options.retryDelay(0, trpcErrorWithRetryAfterHeader('SERVICE_UNAVAILABLE', 503, 'later'))
    ).toBe(1_000);
    expect(
      options.retryDelay(0, trpcErrorWithRetryAfterHeader('TOO_MANY_REQUESTS', 429, '0'))
    ).toBe(1_000);
  });

  it('recovers from two consecutive 503 failures without surfacing CardLoadFailure', async () => {
    mockGetAuthProviders
      .mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', 503))
      .mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', 503))
      .mockResolvedValueOnce(PROVIDERS);
    mounted = mountWrapper();

    await tick(0);
    expect(mockGetAuthProviders).toHaveBeenCalledTimes(1);
    await tick(1_000);
    expect(mockGetAuthProviders).toHaveBeenCalledTimes(2);
    await tick(2_000);
    await drain();

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(3);
    expect(mounted.container.querySelector('[data-testid="card-load-failure"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')?.textContent).toBe(
      'github'
    );
  });

  it('recovers from consecutive network failures beyond the global single retry', async () => {
    mockGetAuthProviders
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(networkError())
      .mockResolvedValueOnce(PROVIDERS);
    mounted = mountWrapper();

    await tick(0);
    await tick(1_000);
    await tick(2_000);
    await drain();

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(3);
    expect(mounted.container.querySelector('[data-testid="card-load-failure"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')?.textContent).toBe(
      'github'
    );
  });

  it('fails fast without retries on a non-retryable client error', async () => {
    mockGetAuthProviders.mockRejectedValue(trpcError('UNAUTHORIZED', 401));
    mounted = mountWrapper();

    await tick(0);
    await tick(10_000);

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(1);
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')).toBeNull();
    expect(
      mounted.container.querySelector('[data-testid="card-load-failure"]')?.textContent
    ).toContain('Could not load your sign-in methods');
  });

  it('shows CardLoadFailure after bounded transient retries and recovers on Try again', async () => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      mockGetAuthProviders.mockRejectedValueOnce(trpcError('SERVICE_UNAVAILABLE', 503));
    }
    mockGetAuthProviders.mockResolvedValue(PROVIDERS);
    mounted = mountWrapper();

    await tick(0);
    await tick(1_000);
    await tick(2_000);
    await tick(4_000);
    await drain();

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(4);
    expect(
      mounted.container.querySelector('[data-testid="card-load-failure"]')?.textContent
    ).toContain('Could not load your sign-in methods');

    const retry = Promise.withResolvers<unknown>();
    mockGetAuthProviders.mockReturnValueOnce(retry.promise);
    await act(async () => {
      button(mounted!.container, 'Try again').click();
    });
    await drain();

    expect(mounted.container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(mounted.container.querySelector('[data-testid="card-load-failure"]')).toBeNull();

    retry.resolve(PROVIDERS);
    await drain();

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(5);
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')?.textContent).toBe(
      'github'
    );
  });

  it('keeps loaded providers when a background refetch fails', async () => {
    mockGetAuthProviders
      .mockResolvedValueOnce(PROVIDERS)
      .mockRejectedValueOnce(trpcError('BAD_REQUEST', 400));
    mounted = mountWrapper();
    await tick(0);
    await tick(0);
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')?.textContent).toBe(
      'github'
    );

    await act(async () => {
      await mounted!.client.refetchQueries({
        queryKey: ['user', 'getAuthProviders'],
        exact: true,
      });
    });
    await tick(0);

    expect(mockGetAuthProviders).toHaveBeenCalledTimes(2);
    expect(mounted.container.querySelector('[data-testid="card-load-failure"]')).toBeNull();
    expect(mounted.container.querySelector('[data-testid="login-methods-card"]')?.textContent).toBe(
      'github'
    );
  });

  it('renders the loading skeleton for an unhydrated server render', () => {
    const client = new QueryClient();

    const html = renderStatic(client);

    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('login-methods-card');
    client.clear();
  });

  it('keeps the loading skeleton when a pending query is not fetching yet', () => {
    const client = new QueryClient();

    const html = renderStatic(client, true);

    expect(html).toContain('data-slot="skeleton"');
    expect(html).not.toContain('login-methods-card');
    expect(mockGetAuthProviders).not.toHaveBeenCalled();
    client.clear();
  });

  it('renders hydrated providers immediately without a client fetch', () => {
    const client = new QueryClient();
    client.setQueryData(['user', 'getAuthProviders'], PROVIDERS);

    const html = renderStatic(client);

    expect(html).toContain('login-methods-card');
    expect(html).toContain('github');
    expect(html).not.toContain('data-slot="skeleton"');
    expect(mockGetAuthProviders).not.toHaveBeenCalled();
    client.clear();
  });
});
