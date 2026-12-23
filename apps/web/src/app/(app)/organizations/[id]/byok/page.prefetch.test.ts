import React, { Suspense } from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const ORG_ID = '00000000-0000-4000-8000-000000000008';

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
const SHARED_OPENAI_STATUS_DATA = { state: 'connected' };
const CLAUDE_STATUS_DATA = { state: 'not_connected' };
const FALLBACK_DATA = { enabled: false };

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockBYOKContent = jest.fn((_props: unknown) => null);
const defaultOpenAiStatusQueryOptions = (
  input: unknown
): {
  queryKey: unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
} => ({
  queryKey: ['openAiChatGpt', 'status', input],
  queryFn: () =>
    Promise.resolve(
      (input as { scope?: string }).scope === 'shared_services'
        ? SHARED_OPENAI_STATUS_DATA
        : OPENAI_STATUS_DATA
    ),
});
const mockOpenAiStatusQueryOptions = jest.fn(defaultOpenAiStatusQueryOptions);
const mockClaudeStatusQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['claudeBilling', 'status', input],
  queryFn: () => Promise.resolve(CLAUDE_STATUS_DATA),
}));
const mockByokFallbackQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['byok', 'getKiloCreditsFallback', input],
  queryFn: () => Promise.resolve(FALLBACK_DATA),
}));
const mockByokListQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['byok', 'list', input],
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
const mockByokPrivateProvidersEnabledQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['byok', 'private-providers-enabled', input],
  queryFn: () => Promise.resolve(PRIVATE_PROVIDERS_ENABLED_DATA),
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

type LayoutRenderArgs = {
  organization: Record<string, unknown>;
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
};
type LayoutProps = {
  render: (args: LayoutRenderArgs) => React.ReactNode;
};
let mockLayoutAuth: { organization: Record<string, unknown>; role: string };
const mockOrganizationByPageLayout = jest.fn((props: LayoutProps) =>
  props.render({
    organization: mockLayoutAuth.organization,
    role: mockLayoutAuth.role,
    isGlobalAdmin: false,
    isSupport: false,
  })
);

jest.mock('@sentry/nextjs', () => ({ captureException: mockCaptureException }));
jest.mock('@/routers/root-router', () => ({ rootRouter: {} }));
jest.mock('@trpc/tanstack-react-query', () => ({
  createTRPCOptionsProxy: mockCreateTRPCOptionsProxy,
}));
jest.mock('@kilocode/web-shared/lib/trpc/init', () => ({
  createTRPCContext: mockCreateTRPCContext,
}));
jest.mock('@/components/organizations/OrganizationByPageLayout', () => ({
  OrganizationByPageLayout: mockOrganizationByPageLayout,
}));
jest.mock('@/components/organizations/BYOKContent', () => ({
  BYOKContent: mockBYOKContent,
}));

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type PageElementProps = {
  children?: React.ReactNode;
  state?: unknown;
} & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;
type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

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

async function resolveContent(pageElement: React.ReactNode): Promise<React.ReactNode> {
  const layout = collectElements(pageElement).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const rendered = mockOrganizationByPageLayout(layout.props as unknown as LayoutProps);
  const suspense = collectElements(rendered).find(element => element.type === Suspense);
  if (!suspense) throw new Error('missing Suspense');
  const child = React.Children.toArray(suspense.props.children)[0];
  if (!React.isValidElement<Record<string, unknown>>(child)) {
    throw new Error('missing BYOK content');
  }
  return await (child.type as unknown as AsyncContent)(child.props);
}

async function loadPageElement() {
  const Page = (await import('./page')).default;
  return await Page({ params: Promise.resolve({ id: ORG_ID }) });
}

async function resolvePage() {
  return await resolveContent(await loadPageElement());
}

describe('OrganizationBYOKPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockLayoutAuth = { organization: { id: ORG_ID }, role: 'owner' };
  });

  it('seeds organization connections, fallback, and owner queries on first render', async () => {
    const content = await resolvePage();
    const scopedInput = { organizationId: ORG_ID };

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      scope: 'shared_services',
    });
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokListQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokPrivateProvidersEnabledQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokSupportedModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: false });
    expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, ['openAiChatGpt', 'status', scopedInput])).toEqual(
      OPENAI_STATUS_DATA
    );
    expect(
      hydratedQueryData(content, [
        'openAiChatGpt',
        'status',
        { organizationId: ORG_ID, scope: 'shared_services' },
      ])
    ).toEqual(SHARED_OPENAI_STATUS_DATA);
    expect(hydratedQueryData(content, ['claudeBilling', 'status', scopedInput])).toEqual(
      CLAUDE_STATUS_DATA
    );
    expect(hydratedQueryData(content, ['byok', 'getKiloCreditsFallback', scopedInput])).toEqual(
      FALLBACK_DATA
    );
    expect(hydratedQueryData(content, ['byok', 'list', scopedInput])).toEqual(LIST_DATA);
    expect(hydratedQueryData(content, ['byok', 'supported-models'])).toEqual(SUPPORTED_MODELS_DATA);
    expect(hydratedQueryData(content, ['byok', 'catalog-mode-supported-models'])).toBeUndefined();
    expect(hydratedQueryData(content, ['byok', 'private-providers-enabled', scopedInput])).toBe(
      PRIVATE_PROVIDERS_ENABLED_DATA
    );
    const rendered = collectElements(content).find(element => element.type === mockBYOKContent);
    expect(rendered?.props).toMatchObject({ organizationId: ORG_ID, role: 'owner' });
  });

  it('prefetches only the catalog mode demanded by listed catalog-mode keys', async () => {
    mockByokListQueryOptions.mockImplementationOnce((input: unknown) => ({
      queryKey: ['byok', 'list', input],
      queryFn: () =>
        Promise.resolve(LIST_DATA.map(key => ({ ...key, serve_catalog_models: true }))),
    }));
    const content = await resolvePage();

    expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
    expect(mockByokCatalogModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: true });
    expect(hydratedQueryData(content, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
    expect(hydratedQueryData(content, ['byok', 'supported-models'])).toBeUndefined();
  });

  it('prefetches both catalog modes for a mixed provider-mode and catalog-mode key list', async () => {
    mockByokListQueryOptions.mockImplementationOnce((input: unknown) => ({
      queryKey: ['byok', 'list', input],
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
    const content = await resolvePage();

    expect(mockByokSupportedModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: false });
    expect(mockByokCatalogModelsQueryOptions).toHaveBeenCalledWith({ catalogMode: true });
    expect(hydratedQueryData(content, ['byok', 'supported-models'])).toEqual(SUPPORTED_MODELS_DATA);
    expect(hydratedQueryData(content, ['byok', 'catalog-mode-supported-models'])).toEqual(
      CATALOG_MODELS_DATA
    );
  });

  it('seeds only member-visible connection and fallback queries for members', async () => {
    mockLayoutAuth = { organization: { id: ORG_ID }, role: 'member' };
    const content = await resolvePage();
    const scopedInput = { organizationId: ORG_ID };

    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledTimes(1);
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokFallbackQueryOptions).toHaveBeenCalledWith(scopedInput);
    expect(mockByokListQueryOptions).not.toHaveBeenCalled();
    expect(mockByokPrivateProvidersEnabledQueryOptions).not.toHaveBeenCalled();
    expect(hydratedQueryData(content, ['openAiChatGpt', 'status', scopedInput])).toEqual(
      OPENAI_STATUS_DATA
    );
    expect(hydratedQueryData(content, ['claudeBilling', 'status', scopedInput])).toEqual(
      CLAUDE_STATUS_DATA
    );
    expect(hydratedQueryData(content, ['byok', 'getKiloCreditsFallback', scopedInput])).toEqual(
      FALLBACK_DATA
    );
  });

  it('renders the client content without hydration when prefetch context fails', async () => {
    mockCreateTRPCContext.mockRejectedValue(new Error('context unavailable'));
    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(collectElements(content).some(element => element.type === mockBYOKContent)).toBe(true);
    expect(
      hydratedQueryData(content, ['openAiChatGpt', 'status', { organizationId: ORG_ID }])
    ).toBeUndefined();
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const content = await resolvePage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockBYOKContent)).toBe(true);
      expect(
        hydratedQueryData(content, ['openAiChatGpt', 'status', { organizationId: ORG_ID }])
      ).toBeUndefined();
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
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['openAiChatGpt', 'status', { organizationId: ORG_ID }])
      ).toBeUndefined();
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
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      await jest.advanceTimersByTimeAsync(0);

      expect(aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['openAiChatGpt', 'status', { organizationId: ORG_ID }])
      ).toBeUndefined();
      expect(
        hydratedQueryData(content, ['claudeBilling', 'status', { organizationId: ORG_ID }])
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
      mockByokListQueryOptions.mockImplementationOnce((input: unknown) => ({
        queryKey: ['byok', 'list', input],
        queryFn: () =>
          new Promise<typeof LIST_DATA>(resolve => {
            resolveList = resolve;
          }),
      }));
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(mockByokListQueryOptions).toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveList(LIST_DATA);
      await jest.advanceTimersByTimeAsync(0);

      expect(mockByokSupportedModelsQueryOptions).not.toHaveBeenCalled();
      expect(mockByokCatalogModelsQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(
        hydratedQueryData(content, ['byok', 'list', { organizationId: ORG_ID }])
      ).toBeUndefined();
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
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      rejectContext(new Error('late context failure'));
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(collectElements(content).some(element => element.type === mockBYOKContent)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
