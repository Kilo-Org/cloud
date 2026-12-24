import React, { Suspense } from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const ORG_ID = '00000000-0000-4000-8000-000000000008';
const BYOK_RULES_DATA = { rules: ['openai/gpt-5'] };
const GATEWAY_SETTINGS_DATA = { available: true, disable_new_models: false };

const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockPage = jest.fn((_props: unknown) => null);
type QueryOptions = {
  queryKey: unknown[];
  queryFn: (context: { signal: AbortSignal }) => Promise<unknown>;
};
const defaultByokRulesQueryOptions = (input: unknown, _options?: unknown): QueryOptions => ({
  queryKey: ['organizations', 'settings', 'getKiloByokOnlyProviderRules', input],
  queryFn: () => Promise.resolve(BYOK_RULES_DATA),
});
const defaultGatewaySettingsQueryOptions = (input: unknown, _options?: unknown): QueryOptions => ({
  queryKey: ['organizations', 'settings', 'getGatewaySettings', input],
  queryFn: () => Promise.resolve(GATEWAY_SETTINGS_DATA),
});
const mockByokRulesQueryOptions = jest.fn(defaultByokRulesQueryOptions);
const mockGatewaySettingsQueryOptions = jest.fn(defaultGatewaySettingsQueryOptions);
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  organizations: {
    settings: {
      getKiloByokOnlyProviderRules: { queryOptions: mockByokRulesQueryOptions },
      getGatewaySettings: { queryOptions: mockGatewaySettingsQueryOptions },
    },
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
jest.mock(
  '@/components/organizations/providers-and-models/OrganizationProvidersAndModelsPage',
  () => ({
    OrganizationProvidersAndModelsPage: mockPage,
  })
);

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
    throw new Error('missing providers and models content');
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

describe('OrganizationProvidersAndModelsPage prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
    mockByokRulesQueryOptions.mockImplementation(defaultByokRulesQueryOptions);
    mockGatewaySettingsQueryOptions.mockImplementation(defaultGatewaySettingsQueryOptions);
    mockLayoutAuth = {
      organization: { id: ORG_ID, plan: 'enterprise', settings: {} },
      role: 'owner',
    };
  });

  it('seeds BYOK rules and gateway settings for enterprise organizations', async () => {
    const content = await resolvePage();
    const scopedInput = { organizationId: ORG_ID };
    const prefetchOptions = { trpc: { abortOnUnmount: true } };

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockByokRulesQueryOptions).toHaveBeenCalledWith(scopedInput, prefetchOptions);
    expect(mockGatewaySettingsQueryOptions).toHaveBeenCalledWith(scopedInput, prefetchOptions);
    expect(
      hydratedQueryData(content, [
        'organizations',
        'settings',
        'getKiloByokOnlyProviderRules',
        scopedInput,
      ])
    ).toEqual(BYOK_RULES_DATA);
    expect(
      hydratedQueryData(content, ['organizations', 'settings', 'getGatewaySettings', scopedInput])
    ).toEqual(GATEWAY_SETTINGS_DATA);
    const rendered = collectElements(content).find(element => element.type === mockPage);
    expect(rendered?.props).toMatchObject({
      organizationId: ORG_ID,
      role: 'owner',
      initialOrganization: { plan: 'enterprise', settings: {} },
    });
  });

  it('skips enterprise prefetching for non-enterprise organizations', async () => {
    mockLayoutAuth = {
      organization: { id: ORG_ID, plan: 'teams', settings: {} },
      role: 'owner',
    };

    const content = await resolvePage();

    expect(mockCreateTRPCContext).not.toHaveBeenCalled();
    expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
    expect(mockByokRulesQueryOptions).not.toHaveBeenCalled();
    expect(mockGatewaySettingsQueryOptions).not.toHaveBeenCalled();
    expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
  });

  it('renders client content without hydration when a prefetch query fails', async () => {
    const queryError = new Error('Failed to fetch');
    mockByokRulesQueryOptions.mockReturnValueOnce({
      queryKey: [
        'organizations',
        'settings',
        'getKiloByokOnlyProviderRules',
        { organizationId: ORG_ID },
      ],
      queryFn: () => Promise.reject(queryError),
    });

    const content = await resolvePage();

    expect(mockCaptureException).toHaveBeenCalledWith(queryError);
    expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
    expect(
      hydratedQueryData(content, [
        'organizations',
        'settings',
        'getKiloByokOnlyProviderRules',
        { organizationId: ORG_ID },
      ])
    ).toBeUndefined();
    expect(
      hydratedQueryData(content, [
        'organizations',
        'settings',
        'getGatewaySettings',
        { organizationId: ORG_ID },
      ])
    ).toEqual(GATEWAY_SETTINGS_DATA);
  });

  it.each(['UNAUTHORIZED', 'FORBIDDEN'] as const)(
    'does not report expected %s refusals from the prefetch context to Sentry',
    async code => {
      mockCreateTRPCContext.mockRejectedValue(new TRPCError({ code }));
      const content = await resolvePage();

      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
      expect(
        hydratedQueryData(content, [
          'organizations',
          'settings',
          'getKiloByokOnlyProviderRules',
          { organizationId: ORG_ID },
        ])
      ).toBeUndefined();
    }
  );

  it('reports a genuine query failure even when the sibling query times out', async () => {
    jest.useFakeTimers();
    try {
      const queryError = new Error('Failed to load BYOK rules');
      mockByokRulesQueryOptions.mockReturnValueOnce({
        queryKey: [
          'organizations',
          'settings',
          'getKiloByokOnlyProviderRules',
          { organizationId: ORG_ID },
        ],
        queryFn: () => Promise.reject(queryError),
      });
      mockGatewaySettingsQueryOptions.mockReturnValueOnce({
        queryKey: ['organizations', 'settings', 'getGatewaySettings', { organizationId: ORG_ID }],
        queryFn: ({ signal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      });
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      expect(mockCaptureException).toHaveBeenCalledWith(queryError);
      expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('cancels an in-flight prefetch before dehydration when the timeout elapses', async () => {
    jest.useFakeTimers();
    try {
      let querySignal: AbortSignal | undefined;
      let aborted = false;
      mockByokRulesQueryOptions.mockReturnValueOnce({
        queryKey: [
          'organizations',
          'settings',
          'getKiloByokOnlyProviderRules',
          { organizationId: ORG_ID },
        ],
        queryFn: ({ signal }) => {
          querySignal = signal;
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          });
        },
      });
      const pageElement = await loadPageElement();
      const contentPromise = resolveContent(pageElement);

      await jest.advanceTimersByTimeAsync(0);
      expect(querySignal).toBeDefined();
      expect(querySignal?.aborted).toBe(false);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;

      expect(aborted).toBe(true);
      expect(querySignal?.aborted).toBe(true);
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
      expect(
        hydratedQueryData(content, [
          'organizations',
          'settings',
          'getKiloByokOnlyProviderRules',
          { organizationId: ORG_ID },
        ])
      ).toBeUndefined();
      expect(
        hydratedQueryData(content, [
          'organizations',
          'settings',
          'getGatewaySettings',
          { organizationId: ORG_ID },
        ])
      ).toEqual(GATEWAY_SETTINGS_DATA);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a late context rejection after the timeout', async () => {
    jest.useFakeTimers();
    try {
      let rejectContext: (reason: unknown) => void = () => {};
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
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(collectElements(content).some(element => element.type === mockPage)).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });
});
