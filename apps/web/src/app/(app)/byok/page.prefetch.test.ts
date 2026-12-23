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

const mockGetUserAuthOrRedirect = jest.fn<
  (redirect?: string) => Promise<{
    auth: { user: { id: string }; authFailedResponse: null };
    headersList: Headers;
  }>
>();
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
jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserAuthOrRedirect: mockGetUserAuthOrRedirect,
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

function findPrefetchContent(page: React.ReactNode): PageElement {
  const content = collectElements(page).find(
    element => typeof element.type === 'function' && 'auth' in element.props
  );
  if (!content) throw new Error('missing Suspense-wrapped prefetch content');
  return content;
}

async function renderPrefetchContent(content: PageElement): Promise<React.ReactNode> {
  const component = content.type as (props: PageElementProps) => Promise<React.ReactNode>;
  return await component(content.props);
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
  const auth = { user: { id: 'user-1' }, authFailedResponse: null } as const;
  const headersList = new Headers({ cookie: 'session=test' });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserAuthOrRedirect.mockResolvedValue({ auth, headersList });
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('streams prefetch inside Suspense and reuses the resolved auth and headers', async () => {
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();

    expect(mockGetUserAuthOrRedirect).toHaveBeenCalledWith();
    // The page shell must return before the prefetch starts so slow backend
    // queries do not block initial SSR HTML delivery.
    expect(page.type).toBe(Suspense);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();

    const content = findPrefetchContent(page);
    const rendered = await renderPrefetchContent(content);

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockCreateTRPCContext).toHaveBeenCalledWith({ auth, headersList });
    expect(mockByokListQueryOptions).toHaveBeenCalledWith({});
    expect(mockByokPrivateProvidersEnabledQueryOptions).toHaveBeenCalledWith({});
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({});
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith({ organizationId: undefined });
    expect(hydratedQueryData(rendered, ['byok', 'list', {}])).toEqual(LIST_DATA);
    expect(hydratedQueryData(rendered, ['byok', 'supported-models'])).toEqual(
      SUPPORTED_MODELS_DATA
    );
    expect(hydratedQueryData(rendered, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
    expect(hydratedQueryData(rendered, ['byok', 'private-providers-enabled', {}])).toBe(
      PRIVATE_PROVIDERS_ENABLED_DATA
    );
    expect(hydratedQueryData(rendered, ['openAiChatGpt', 'status', {}])).toEqual(
      OPENAI_STATUS_DATA
    );
    expect(
      hydratedQueryData(rendered, ['claudeBilling', 'status', { organizationId: undefined }])
    ).toEqual(CLAUDE_STATUS_DATA);
    expect(
      hydratedQueryData(rendered, ['byok', 'getKiloCreditsFallback', { organizationId: undefined }])
    ).toEqual(FALLBACK_DATA);
    expect(
      collectElements(rendered).some(element => element.type === mockPersonalBYOKPageClient)
    ).toBe(true);
  });

  it('propagates the unauthenticated redirect before prefetching', async () => {
    const redirectSentinel = new Error('NEXT_REDIRECT');
    mockGetUserAuthOrRedirect.mockRejectedValue(redirectSentinel);
    const PersonalBYOKPage = await loadPage();

    await expect(PersonalBYOKPage()).rejects.toBe(redirectSentinel);
    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
  });

  it('renders the client page without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const PersonalBYOKPage = await loadPage();
    const page = await PersonalBYOKPage();
    const rendered = await renderPrefetchContent(findPrefetchContent(page));

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(
      collectElements(rendered).some(element => element.type === mockPersonalBYOKPageClient)
    ).toBe(true);
    expect(hydratedQueryData(rendered, ['byok', 'list', {}])).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const PersonalBYOKPage = await loadPage();
      const page = await PersonalBYOKPage();
      const rendered = await renderPrefetchContent(findPrefetchContent(page));

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        collectElements(rendered).some(element => element.type === mockPersonalBYOKPageClient)
      ).toBe(true);
      expect(hydratedQueryData(rendered, ['byok', 'list', {}])).toBeUndefined();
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
      const content = findPrefetchContent(page);
      const renderedPromise = renderPrefetchContent(content);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const rendered = await renderedPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueryData(rendered, ['byok', 'list', {}])).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});
