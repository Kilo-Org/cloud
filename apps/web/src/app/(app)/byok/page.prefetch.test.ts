import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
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

const mockGetUserFromAuthOrRedirect =
  jest.fn<(redirect?: string) => Promise<Record<string, unknown>>>();
const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockPersonalBYOKPageClient = jest.fn(() => null);
const mockByokListQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['byok', 'list', {}],
  queryFn: () => Promise.resolve(LIST_DATA),
}));
const mockByokSupportedModelsQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['byok', 'supported-models'],
  queryFn: () => Promise.resolve(SUPPORTED_MODELS_DATA),
}));
const mockByokCatalogModelsQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['byok', 'catalog-mode-supported-models'],
  queryFn: () => Promise.resolve(CATALOG_MODELS_DATA),
}));
const mockByokPrivateProvidersEnabledQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['byok', 'private-providers-enabled', {}],
  queryFn: () => Promise.resolve(PRIVATE_PROVIDERS_ENABLED_DATA),
}));
const mockByokFallbackQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['byok', 'getKiloCreditsFallback', { organizationId: undefined }],
  queryFn: () => Promise.resolve(FALLBACK_DATA),
}));
const defaultOpenAiStatusQueryOptions = (
  input: unknown
): {
  queryKey: unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
} => ({
  queryKey: ['openAiChatGpt', 'status', input],
  queryFn: () => Promise.resolve(OPENAI_STATUS_DATA),
});
const mockOpenAiStatusQueryOptions = jest.fn(defaultOpenAiStatusQueryOptions);
const mockClaudeStatusQueryOptions = jest.fn((_input: unknown) => ({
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

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuthOrRedirect: mockGetUserFromAuthOrRedirect,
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

describe('PersonalBYOKPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserFromAuthOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('seeds keys, connections, and fallback so the loaded page paints first', async () => {
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockGetUserFromAuthOrRedirect).toHaveBeenCalledWith();
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockByokListQueryOptions).toHaveBeenCalledWith({});
    expect(mockByokPrivateProvidersEnabledQueryOptions).not.toHaveBeenCalled();
    expect(mockByokSupportedModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: false });
    expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({});
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(hydratedQueryData(page, ['byok', 'list', {}])).toEqual(LIST_DATA);
    expect(hydratedQueryData(page, ['byok', 'supported-models'])).toEqual(SUPPORTED_MODELS_DATA);
    expect(hydratedQueryData(page, ['byok', 'catalog-mode-supported-models'])).toBeUndefined();
    expect(hydratedQueryData(page, ['byok', 'private-providers-enabled', {}])).toBeUndefined();
    expect(hydratedQueryData(page, ['openAiChatGpt', 'status', {}])).toEqual(OPENAI_STATUS_DATA);
    expect(
      hydratedQueryData(page, ['claudeBilling', 'status', { organizationId: undefined }])
    ).toEqual(CLAUDE_STATUS_DATA);
    expect(
      hydratedQueryData(page, ['byok', 'getKiloCreditsFallback', { organizationId: undefined }])
    ).toEqual(FALLBACK_DATA);
    expect(collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)).toBe(
      true
    );
  });

  it('prefetches only the catalog mode demanded by listed catalog-mode keys', async () => {
    mockByokListQueryOptions.mockImplementationOnce(() => ({
      queryKey: ['byok', 'list', {}],
      queryFn: () =>
        Promise.resolve(LIST_DATA.map(key => ({ ...key, serve_catalog_models: true }))),
    }));
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
    expect(mockByokCatalogModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: true });
    expect(hydratedQueryData(page, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
    expect(hydratedQueryData(page, ['byok', 'supported-models'])).toBeUndefined();
  });

  it('prefetches both catalog modes for a mixed provider-mode and catalog-mode key list', async () => {
    mockByokListQueryOptions.mockImplementationOnce(() => ({
      queryKey: ['byok', 'list', {}],
      queryFn: () =>
        Promise.resolve([
          { ...LIST_DATA[0], id: 'provider-key', serve_catalog_models: false },
          {
            ...LIST_DATA[0],
            id: 'catalog-key',
            provider_id: 'openai',
            serve_catalog_models: true,
          },
        ]),
    }));
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockByokSupportedModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: false });
    expect(mockByokCatalogModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: true });
    expect(hydratedQueryData(page, ['byok', 'supported-models'])).toEqual(SUPPORTED_MODELS_DATA);
    expect(hydratedQueryData(page, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetUserFromAuthOrRedirect.mockRejectedValue(redirectSentinel);
    const PersonalBYOKPage = await loadPage();

    await expect(PersonalBYOKPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['byok', 'list', {}])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const PersonalBYOKPage = await loadPage();
      const page = await PersonalBYOKPage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)
      ).toBe(true);
      expect(hydratedQueryData(page, ['byok', 'list', {}])).toBeUndefined();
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
      const PersonalBYOKPage = await loadPage();
      const pagePromise = PersonalBYOKPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels timed-out prefetches before dehydration while keeping resolved queries', async () => {
    jest.useFakeTimers();
    try {
      let aborted = false;
      mockOpenAiStatusQueryOptions.mockImplementation((input: unknown) => ({
        queryKey: ['openAiChatGpt', 'status', input],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          }),
      }));
      const PersonalBYOKPage = await loadPage();
      const pagePromise = PersonalBYOKPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({});

      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      await jest.advanceTimersByTimeAsync(0);

      expect(aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['openAiChatGpt', 'status', {}])).toBeUndefined();
      expect(
        hydratedQueryData(page, ['claudeBilling', 'status', { organizationId: undefined }])
      ).toEqual(CLAUDE_STATUS_DATA);
    } finally {
      mockOpenAiStatusQueryOptions.mockImplementation(defaultOpenAiStatusQueryOptions);
      jest.useRealTimers();
    }
  });

  it('does not start catalog prefetches when the key list resolves after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let resolveList: (keys: typeof LIST_DATA) => void = () => {};
      mockByokListQueryOptions.mockImplementationOnce(() => ({
        queryKey: ['byok', 'list', {}],
        queryFn: () =>
          new Promise<typeof LIST_DATA>(resolve => {
            resolveList = resolve;
          }),
      }));
      const PersonalBYOKPage = await loadPage();
      const pagePromise = PersonalBYOKPage();

      await jest.advanceTimersByTimeAsync(0);
      expect(mockByokListQueryOptions).toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      resolveList(LIST_DATA);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
      expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(page, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a context rejection that arrives after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (error: Error) => void = () => {};
      mockCreateTRPCContext.mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectContext = reject;
          })
      );
      const PersonalBYOKPage = await loadPage();
      const pagePromise = PersonalBYOKPage();

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const page = await pagePromise;
      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(
        collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
