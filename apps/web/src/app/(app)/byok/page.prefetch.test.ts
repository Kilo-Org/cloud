import React from 'react';
import { Writable } from 'node:stream';
import { renderToPipeableStream } from 'react-dom/server';
import {
  HydrationBoundary,
  QueryClient,
  QueryClientProvider,
  hydrate,
} from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { parseHTML } from 'linkedom';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const LIST_DATA = [
  {
    id: 'key-1',
    provider_id: 'anthropic',
    provider_name: 'Anthropic',
    management_source: 'user',
    is_enabled: true,
    serve_catalog_models: false,
    supports_catalog_mode: false,
    can_change_catalog_mode: false,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    created_by: 'user-1',
    private_provider: null,
  },
];
const SUPPORTED_MODELS_DATA = { anthropic: ['claude-sonnet-4'] };
const CATALOG_MODELS_DATA = { anthropic: ['anthropic/claude-sonnet-4'] };
const PRIVATE_PROVIDERS_ENABLED_DATA = false;
const OPENAI_STATUS_DATA = { state: 'disconnected' };
const CLAUDE_STATUS_DATA = { state: 'not_connected' };
const FALLBACK_DATA = { enabled: false };

const AUTH_RESPONSE = { user: { id: 'user-1' }, authFailedResponse: null };
const mockGetServerComponentUserOrRedirect =
  jest.fn<
    (redirect?: string) => Promise<{ auth: Record<string, unknown>; user: Record<string, unknown> }>
  >();
const mockCreateTRPCContext =
  jest.fn<(opts?: Record<string, unknown>) => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockPersonalBYOKPageClient = jest.fn<() => React.ReactElement | null>(() => null);
type TrpcQueryOptions = { trpc?: { abortOnUnmount?: boolean } };
type MockQueryOptions = {
  queryKey: unknown[];
  queryFn: (ctx: { signal: AbortSignal }) => Promise<unknown>;
};

const mockByokListQueryOptions = jest.fn<
  (_input: unknown, options?: TrpcQueryOptions) => MockQueryOptions
>(_input => ({
  queryKey: ['byok', 'list', {}],
  queryFn: () => Promise.resolve(LIST_DATA),
}));
const mockByokSupportedModelsQueryOptions = jest.fn(
  (_input: unknown, _options?: TrpcQueryOptions) => ({
    queryKey: ['byok', 'supported-models'],
    queryFn: () => Promise.resolve(SUPPORTED_MODELS_DATA),
  })
);
const mockByokCatalogModelsQueryOptions = jest.fn(
  (_input: unknown, _options?: TrpcQueryOptions) => ({
    queryKey: ['byok', 'catalog-mode-supported-models'],
    queryFn: () => Promise.resolve(CATALOG_MODELS_DATA),
  })
);
const mockByokPrivateProvidersEnabledQueryOptions = jest.fn(
  (_input: unknown, _options?: TrpcQueryOptions) => ({
    queryKey: ['byok', 'private-providers-enabled', {}],
    queryFn: () => Promise.resolve(PRIVATE_PROVIDERS_ENABLED_DATA),
  })
);
const mockByokFallbackQueryOptions = jest.fn((_input: unknown, _options?: TrpcQueryOptions) => ({
  queryKey: ['byok', 'getKiloCreditsFallback', { organizationId: undefined }],
  queryFn: () => Promise.resolve(FALLBACK_DATA),
}));
const mockOpenAiStatusQueryOptions = jest.fn((_input: unknown, _options?: TrpcQueryOptions) => ({
  queryKey: ['openAiChatGpt', 'status', {}],
  queryFn: () => Promise.resolve(OPENAI_STATUS_DATA),
}));
const mockClaudeStatusQueryOptions = jest.fn((_input: unknown, _options?: TrpcQueryOptions) => ({
  queryKey: ['claudeBilling', 'status', { organizationId: undefined }],
  queryFn: () => Promise.resolve(CLAUDE_STATUS_DATA),
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  byok: {
    list: { queryOptions: mockByokListQueryOptions },
    listModelDetails: {
      queryOptions: (input: { catalogMode: boolean }) =>
        input.catalogMode
          ? mockByokCatalogModelsQueryOptions(input)
          : mockByokSupportedModelsQueryOptions(input),
    },
    privateProvidersEnabled: { queryOptions: mockByokPrivateProvidersEnabledQueryOptions },
    getKiloCreditsFallback: { queryOptions: mockByokFallbackQueryOptions },
  },
  openAiChatGpt: {
    status: { queryOptions: mockOpenAiStatusQueryOptions },
  },
  claudeBilling: {
    status: { queryOptions: mockClaudeStatusQueryOptions },
  },
}));

jest.mock('@/components/PageLayout', () => ({
  PageLayout: ({ title, children }: { title: React.ReactNode; children: React.ReactNode }) =>
    React.createElement('div', { 'data-page-title': title }, children),
}));
jest.mock('@/components/ui/skeleton', () => ({
  Skeleton: (props: Record<string, unknown>) =>
    React.createElement('div', { 'data-slot': 'skeleton', ...props }),
}));
jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/lib/auth/server-component-auth', () => ({
  getServerComponentUserOrRedirect: mockGetServerComponentUserOrRedirect,
}));
jest.mock('./PersonalBYOKPageClient', () => ({
  PersonalBYOKPageClient: mockPersonalBYOKPageClient,
}));

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueryData(node: React.ReactNode, key: readonly unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function loadPage() {
  return (await import('./page')).default;
}

function findDeferredContent(page: PageElement): PageElement | undefined {
  if (page.type !== React.Suspense) return undefined;
  return React.Children.toArray(page.props.children).find(
    (child): child is PageElement =>
      React.isValidElement<PageElementProps>(child) && typeof child.type === 'function'
  );
}

async function startPageContent() {
  const PersonalBYOKPage = await loadPage();
  const page = (await PersonalBYOKPage()) as PageElement;
  const deferred = findDeferredContent(page);
  const contentPromise = deferred
    ? (deferred.type as (props: PageElementProps) => Promise<React.ReactNode>)(deferred.props)
    : Promise.resolve<React.ReactNode>(page);
  return { page, contentPromise };
}

async function renderPageContent() {
  const { contentPromise } = await startPageContent();
  return contentPromise;
}

function createDeferredContent(promise: Promise<React.ReactNode>) {
  let status: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  let value: React.ReactNode = null;
  let error: unknown;
  const settled = promise.then(
    result => {
      status = 'fulfilled';
      value = result;
    },
    reason => {
      status = 'rejected';
      error = reason;
    }
  );
  return function DeferredContent() {
    if (status === 'pending') throw settled;
    if (status === 'rejected') throw error;
    return value;
  };
}

function toStreamableTree(element: PageElement): React.ReactElement {
  if (element.type !== React.Suspense) return element;
  const children = React.Children.toArray(element.props.children).map(child => {
    if (React.isValidElement<PageElementProps>(child) && typeof child.type === 'function') {
      const content = (child.type as (props: PageElementProps) => Promise<React.ReactNode>)(
        child.props
      );
      return React.createElement(createDeferredContent(Promise.resolve(content)));
    }
    return child;
  });
  return React.cloneElement(element, undefined, ...children);
}

type StreamedShell = {
  shell: Promise<string>;
  allReady: Promise<string>;
  abort: () => void;
};

function renderStreamedShell(element: PageElement): StreamedShell {
  const chunks: string[] = [];
  let resolveShell: (html: string) => void = () => {};
  let rejectShell: (error: unknown) => void = () => {};
  let resolveAllReady: (html: string) => void = () => {};
  let rejectAllReady: (error: unknown) => void = () => {};
  const shell = new Promise<string>((resolve, reject) => {
    resolveShell = resolve;
    rejectShell = reject;
  });
  const allReady = new Promise<string>((resolve, reject) => {
    resolveAllReady = resolve;
    rejectAllReady = reject;
  });
  let shellSettled = false;
  let allReadySettled = false;
  const settleShell = () => {
    if (shellSettled) return;
    shellSettled = true;
    resolveShell(chunks.join(''));
  };
  const settleAllReady = () => {
    if (allReadySettled) return;
    allReadySettled = true;
    resolveAllReady(chunks.join(''));
  };
  const writable = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  writable.on('finish', () => {
    settleShell();
    settleAllReady();
  });
  writable.on('error', error => {
    if (!shellSettled) {
      shellSettled = true;
      rejectShell(error);
    }
    if (!allReadySettled) {
      allReadySettled = true;
      rejectAllReady(error);
    }
  });
  const tree = React.createElement(
    'html',
    null,
    React.createElement('head'),
    React.createElement(
      'body',
      null,
      React.createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        toStreamableTree(element)
      )
    )
  );
  const handle = renderToPipeableStream(tree, {
    onShellReady() {
      queueMicrotask(() => {
        handle.pipe(writable);
        setImmediate(settleShell);
      });
    },
    onAllReady() {
      setImmediate(settleAllReady);
    },
    onShellError(error) {
      if (!shellSettled) {
        shellSettled = true;
        rejectShell(error);
      }
      if (!allReadySettled) {
        allReadySettled = true;
        rejectAllReady(error);
      }
    },
    onError(error) {
      if (!shellSettled) {
        shellSettled = true;
        rejectShell(error);
      }
    },
  });
  return { shell, allReady, abort: () => handle.abort() };
}

describe('PersonalBYOKPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPersonalBYOKPageClient.mockReset();
    mockPersonalBYOKPageClient.mockImplementation(() => null);
    mockGetServerComponentUserOrRedirect.mockResolvedValue({
      auth: AUTH_RESPONSE,
      user: { id: 'user-1' },
    });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('seeds keys, connections, and fallback so the loaded page paints first', async () => {
    const content = await renderPageContent();

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith();
    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH_RESPONSE });
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    expect(mockByokListQueryOptions).toHaveBeenCalledWith({}, prefetchOptions);
    expect(mockByokListQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockByokPrivateProvidersEnabledQueryOptions).not.toHaveBeenCalled();
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({}, prefetchOptions);
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith(
      { organizationId: undefined },
      prefetchOptions
    );
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith(
      { organizationId: undefined },
      prefetchOptions
    );
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledTimes(1);
    expect(hydratedQueryData(content, ['byok', 'list', {}])).toEqual(LIST_DATA);
    expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
    expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, ['byok', 'supported-models'])).toBeUndefined();
    expect(hydratedQueryData(content, ['byok', 'catalog-mode-supported-models'])).toBeUndefined();
    expect(hydratedQueryData(content, ['byok', 'private-providers-enabled', {}])).toBeUndefined();
    expect(hydratedQueryData(content, ['openAiChatGpt', 'status', {}])).toEqual(OPENAI_STATUS_DATA);
    expect(
      hydratedQueryData(content, ['claudeBilling', 'status', { organizationId: undefined }])
    ).toEqual(CLAUDE_STATUS_DATA);
    expect(
      hydratedQueryData(content, ['byok', 'getKiloCreditsFallback', { organizationId: undefined }])
    ).toEqual(FALLBACK_DATA);
    expect(
      collectElements(content).some(element => element.type === mockPersonalBYOKPageClient)
    ).toBe(true);
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const PersonalBYOKPage = await loadPage();

    await expect(PersonalBYOKPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const content = await renderPageContent();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      collectElements(content).some(element => element.type === mockPersonalBYOKPageClient)
    ).toBe(true);
    expect(hydratedQueryData(content, ['byok', 'list', {}])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const content = await renderPageContent();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(content).some(element => element.type === mockPersonalBYOKPageClient)
      ).toBe(true);
      expect(hydratedQueryData(content, ['byok', 'list', {}])).toBeUndefined();
    }
  );

  it('skips prefetch when the timeout elapses before the context resolves', async () => {
    jest.useFakeTimers();
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );
      const { contentPromise } = await startPageContent();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a late context rejection after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const { contentPromise } = await startPageContent();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('forwards abortOnUnmount to all four prefetched queries', async () => {
    await renderPageContent();

    const prefetchOptions = { trpc: { abortOnUnmount: true } };
    const calls = [
      mockByokListQueryOptions,
      mockOpenAiStatusQueryOptions,
      mockClaudeStatusQueryOptions,
      mockByokFallbackQueryOptions,
    ];
    expect(calls).toHaveLength(4);
    for (const mock of calls) {
      expect(mock).toHaveBeenCalledTimes(1);
      expect(mock.mock.calls[0]?.[1]).toEqual(prefetchOptions);
    }
  });

  it('cancels in-flight prefetches at the deadline while keeping resolved queries', async () => {
    jest.useFakeTimers();
    try {
      let signalAborted = false;
      mockByokListQueryOptions.mockImplementationOnce(
        (_input: unknown, options?: TrpcQueryOptions) => ({
          queryKey: ['byok', 'list', {}],
          queryFn: ({ signal }: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              if (!options?.trpc?.abortOnUnmount) {
                return;
              }
              if (signal.aborted) {
                signalAborted = true;
                reject(new Error('aborted'));
                return;
              }
              signal.addEventListener('abort', () => {
                signalAborted = true;
                reject(new Error('aborted'));
              });
            }),
        })
      );
      const { contentPromise } = await startPageContent();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockByokListQueryOptions).toHaveBeenCalledTimes(1);
      expect(signalAborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      expect(signalAborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(content, ['byok', 'list', {}])).toBeUndefined();
      expect(hydratedQueryData(content, ['openAiChatGpt', 'status', {}])).toEqual(
        OPENAI_STATUS_DATA
      );
      expect(
        hydratedQueryData(content, ['claudeBilling', 'status', { organizationId: undefined }])
      ).toEqual(CLAUDE_STATUS_DATA);
      expect(
        hydratedQueryData(content, [
          'byok',
          'getKiloCreditsFallback',
          { organizationId: undefined },
        ])
      ).toEqual(FALLBACK_DATA);
    } finally {
      jest.useRealTimers();
    }
  });

  it('streams a non-interactive loading shell before the deferred prefetch resolves', async () => {
    let resolveList: (value: typeof LIST_DATA) => void = () => {};
    mockByokListQueryOptions.mockImplementationOnce(() => ({
      queryKey: ['byok', 'list', {}],
      queryFn: () =>
        new Promise(resolve => {
          resolveList = resolve;
        }),
    }));
    mockPersonalBYOKPageClient.mockImplementationOnce(() =>
      React.createElement('div', { 'data-testid': 'byok-client' })
    );
    const PersonalBYOKPage = await loadPage();
    const pagePromise = PersonalBYOKPage();
    const raced = await Promise.race([
      pagePromise.then(element => ({ kind: 'page' as const, element: element as PageElement })),
      new Promise<{ kind: 'blocked' }>(resolve => {
        setImmediate(() => resolve({ kind: 'blocked' }));
      }),
    ]);
    expect(raced.kind).toBe('page');
    if (raced.kind !== 'page') return;

    const streamed = renderStreamedShell(raced.element);
    try {
      const shell = await streamed.shell;
      const { document } = parseHTML(shell);
      expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
      expect(document.querySelector('[role="status"]')?.textContent).toContain(
        'Loading Bring Your Own Key'
      );
      expect(document.querySelector('button, input, textarea, select, a, [tabindex]')).toBeNull();
      expect(mockByokListQueryOptions).toHaveBeenCalledTimes(1);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      resolveList(LIST_DATA);
      const html = await streamed.allReady;
      expect(html).toContain('data-testid="byok-client"');
    } finally {
      resolveList(LIST_DATA);
      streamed.abort();
      await pagePromise;
    }
  });
});
