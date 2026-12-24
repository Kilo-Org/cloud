import React, { Suspense } from 'react';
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

const AUTH = { user: { id: 'user-1' } };

const mockGetServerComponentUserOrRedirect =
  jest.fn<(redirect?: string) => Promise<{ auth: unknown; user: Record<string, unknown> }>>();
const mockCreateTRPCContext =
  jest.fn<(opts?: { resolvedAuth?: unknown }) => Promise<Record<string, unknown>>>();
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
const mockOpenAiStatusQueryOptions = jest.fn((_input: unknown) => ({
  queryKey: ['openAiChatGpt', 'status', {}],
  queryFn: () => Promise.resolve(OPENAI_STATUS_DATA),
}));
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

function findPrefetchBoundary(page: React.ReactNode) {
  for (const element of collectElements(page)) {
    if (element.type !== Suspense) continue;
    const child = React.Children.toArray(element.props.children).find(
      candidate =>
        React.isValidElement(candidate) &&
        typeof candidate.type === 'function' &&
        candidate.type.name === 'PersonalBYOKPrefetch'
    );
    if (child) {
      return { suspense: element, prefetch: child as PageElement };
    }
  }
  return null;
}

function topLevelChildren(page: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(page)) return [];
  return React.Children.toArray(page.props.children).filter(React.isValidElement) as PageElement[];
}

async function loadPage() {
  return (await import('./page')).default;
}

async function runPrefetch(page: React.ReactNode) {
  const boundary = findPrefetchBoundary(page);
  if (!boundary) throw new Error('missing Suspense-wrapped PersonalBYOKPrefetch');
  const { PersonalBYOKPrefetch } = await import('./PersonalBYOKPrefetch');
  const result = await PersonalBYOKPrefetch(
    boundary.prefetch.props as unknown as Parameters<typeof PersonalBYOKPrefetch>[0]
  );
  return { ...boundary, result };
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

describe('PersonalBYOKPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetServerComponentUserOrRedirect.mockResolvedValue({ auth: AUTH, user: { id: 'user-1' } });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('renders the client immediately and streams prefetch with the resolved auth', async () => {
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockGetServerComponentUserOrRedirect).toHaveBeenCalledWith();
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    const topLevel = topLevelChildren(page);
    const clientSuspenseIndex = topLevel.findIndex(
      element =>
        element.type === Suspense &&
        collectElements(element).some(child => child.type === mockPersonalBYOKPageClient)
    );
    const prefetchSuspenseIndex = topLevel.findIndex(
      element =>
        element.type === Suspense &&
        collectElements(element).some(
          child =>
            React.isValidElement(child) &&
            typeof child.type === 'function' &&
            child.type.name === 'PersonalBYOKPrefetch'
        )
    );
    expect(clientSuspenseIndex).toBeGreaterThanOrEqual(0);
    // The client boundary hydrates against the empty SSR cache; hydration must
    // run after it so the streamed prefetch does not cause a hydration mismatch.
    expect(prefetchSuspenseIndex).toBeGreaterThan(clientSuspenseIndex);
    expect(collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)).toBe(
      true
    );

    const boundary = findPrefetchBoundary(page);
    expect(boundary).not.toBeNull();
    expect(boundary?.suspense.props.fallback).toBeNull();
    expect(boundary?.prefetch.props.resolvedAuth).toBe(AUTH);
    expect(boundary?.prefetch.props.queryClient).toBeUndefined();

    const { result } = await runPrefetch(page);

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ resolvedAuth: AUTH });
    expect(mockByokListQueryOptions).toHaveBeenCalledWith({});
    expect(mockByokPrivateProvidersEnabledQueryOptions).toHaveBeenCalledWith({});
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({});
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
    expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();

    expect(hydratedQueryData(result, ['byok', 'list', {}])).toEqual(LIST_DATA);
    expect(hydratedQueryData(result, ['byok', 'private-providers-enabled', {}])).toBe(
      PRIVATE_PROVIDERS_ENABLED_DATA
    );
    expect(hydratedQueryData(result, ['openAiChatGpt', 'status', {}])).toEqual(OPENAI_STATUS_DATA);
    expect(
      hydratedQueryData(result, ['claudeBilling', 'status', { organizationId: undefined }])
    ).toEqual(CLAUDE_STATUS_DATA);
    expect(
      hydratedQueryData(result, ['byok', 'getKiloCreditsFallback', { organizationId: undefined }])
    ).toEqual(FALLBACK_DATA);
    expect(hydratedQueryData(result, ['byok', 'supported-models'])).toBeUndefined();
    expect(hydratedQueryData(result, ['byok', 'catalog-mode-supported-models'])).toBeUndefined();
  });

  it('propagates the unauthenticated redirect before rendering the page', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetServerComponentUserOrRedirect.mockRejectedValue(redirectSentinel);
    const PersonalBYOKPage = await loadPage();

    await expect(PersonalBYOKPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('renders without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    const { result } = await runPrefetch(page);

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(hydratedQueryData(result, ['byok', 'list', {}])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const PersonalBYOKPage = await loadPage();
      const page = await PersonalBYOKPage();

      const { result } = await runPrefetch(page);

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(result, ['byok', 'list', {}])).toBeUndefined();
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
      const page = await PersonalBYOKPage();

      const prefetchPromise = runPrefetch(page);
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const { result } = await prefetchPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(result, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
