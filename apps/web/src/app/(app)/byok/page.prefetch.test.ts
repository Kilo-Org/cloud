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

const mockHeaders = jest.fn<() => Promise<Headers>>();
const mockGetUserFromAuth = jest.fn<(opts: unknown) => Promise<Record<string, unknown>>>();
const mockUserOrRedirect =
  jest.fn<(auth: unknown, url?: string, opts?: unknown) => Promise<Record<string, unknown>>>();
const mockCreateTRPCContext = jest.fn<(opts?: unknown) => Promise<Record<string, unknown>>>();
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
jest.mock('next/headers', () => ({ headers: mockHeaders }));
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromAuth: mockGetUserFromAuth,
  userOrRedirect: mockUserOrRedirect,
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

async function resolveElement(node: React.ReactNode): Promise<React.ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolveElement));
  if (!React.isValidElement<PageElementProps>(node)) return node;
  // HydrationBoundary is a client React component that reads context; its
  // hydrated state is inspected directly by hydratedQueryData instead.
  if (node.type === HydrationBoundary) return node;
  if (typeof node.type === 'function' && node.type !== mockPersonalBYOKPageClient) {
    const Component = node.type as (
      props: PageElementProps
    ) => React.ReactNode | Promise<React.ReactNode>;
    return resolveElement(await Component(node.props));
  }
  return React.cloneElement(node, undefined, await resolveElement(node.props.children));
}

describe('PersonalBYOKPage prefetch', () => {
  const requestHeaders = new Headers({ 'x-test-header': '1' });
  const auth = { user: { id: 'user-1' }, authFailedResponse: null };

  beforeEach(() => {
    jest.clearAllMocks();
    mockHeaders.mockResolvedValue(requestHeaders);
    mockGetUserFromAuth.mockResolvedValue(auth);
    mockUserOrRedirect.mockResolvedValue({ id: 'user-1' });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('reuses the SSR auth and seeds keys, connections, and fallback', async () => {
    const PersonalBYOKPage = await loadPage();
    const page = await resolveElement(await PersonalBYOKPage());

    expect(mockHeaders).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockGetUserFromAuth).toHaveBeenCalledWith({
      adminOnly: false,
      DANGEROUS_allowBlockedUsers: true,
      requestHeaders,
    });
    expect(mockUserOrRedirect).toHaveBeenCalledWith(auth, '/users/sign_in', { requestHeaders });
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ auth, headersList: requestHeaders });
    expect(mockByokListQueryOptions).toHaveBeenCalledWith({});
    expect(mockByokPrivateProvidersEnabledQueryOptions).toHaveBeenCalledWith({});
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({});
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(hydratedQueryData(page, ['byok', 'list', {}])).toEqual(LIST_DATA);
    expect(hydratedQueryData(page, ['byok', 'supported-models'])).toEqual(SUPPORTED_MODELS_DATA);
    expect(hydratedQueryData(page, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
    expect(hydratedQueryData(page, ['byok', 'private-providers-enabled', {}])).toBe(
      PRIVATE_PROVIDERS_ENABLED_DATA
    );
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

  it('returns the streamed shell without waiting for prefetch', async () => {
    let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
    mockCreateTRPCContext.mockImplementation(
      () =>
        new Promise(resolve => {
          resolveContext = resolve;
        })
    );
    const PersonalBYOKPage = await loadPage();
    const shell = await PersonalBYOKPage();

    expect(collectElements(shell).some(element => element.type === React.Suspense)).toBe(true);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();

    const pagePromise = resolveElement(shell);
    await Promise.resolve();
    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    resolveContext({ user: { id: 'user-1' } });
    const page = await pagePromise;

    expect(collectElements(page).some(element => element.type === mockPersonalBYOKPageClient)).toBe(
      true
    );
    expect(hydratedQueryData(page, ['byok', 'list', {}])).toEqual(LIST_DATA);
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockUserOrRedirect.mockRejectedValue(redirectSentinel);
    const PersonalBYOKPage = await loadPage();

    await expect(PersonalBYOKPage()).rejects.toBe(redirectSentinel);
    expect(mockGetUserFromAuth).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const PersonalBYOKPage = await loadPage();
    const page = await resolveElement(await PersonalBYOKPage());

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
      const page = await resolveElement(await PersonalBYOKPage());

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
      const shell = await PersonalBYOKPage();
      const pagePromise = resolveElement(shell);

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
});
