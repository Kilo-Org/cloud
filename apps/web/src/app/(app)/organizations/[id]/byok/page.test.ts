import React from 'react';
import { HydrationBoundary, QueryClient, hydrate } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const ORG_ID = '00000000-0000-4000-8000-000000000008';

const OPENAI_STATUS = { state: 'disconnected', email: null, subject: null, connectedAt: null };
const CLAUDE_STATUS = { state: 'not_connected', connectedAt: null };
const SHARED_STATUS = { state: 'disconnected', email: null, subject: null, connectedAt: null };

const mockOpenAiStatusQueryOptions = jest.fn(
  (input: { scope?: string } & Record<string, unknown>) => ({
    queryKey: ['openAiChatGpt', 'status', input],
    queryFn: async () => (input.scope === 'shared_services' ? SHARED_STATUS : OPENAI_STATUS),
  })
);
const mockClaudeStatusQueryOptions = jest.fn((input: unknown) => ({
  queryKey: ['claudeBilling', 'status', input],
  queryFn: async () => CLAUDE_STATUS,
}));
const mockCreateTRPCOptionsProxy = jest.fn((_args: unknown) => ({
  openAiChatGpt: { status: { queryOptions: mockOpenAiStatusQueryOptions } },
  claudeBilling: { status: { queryOptions: mockClaudeStatusQueryOptions } },
}));
const mockCreateTRPCContext = jest.fn<() => Promise<Record<string, unknown>>>();
const mockCaptureException = jest.fn();
const mockBYOKContent = jest.fn((_props: unknown) => null);

type LayoutRenderArgs = {
  organization: { id: string; name: string };
  role: string;
  isGlobalAdmin: boolean;
  isSupport: boolean;
};
let mockLayoutRole = 'owner';
const mockOrganizationByPageLayout = jest.fn(
  (props: { render: (args: LayoutRenderArgs) => React.ReactNode }) =>
    props.render({
      organization: { id: ORG_ID, name: 'Acme' },
      role: mockLayoutRole,
      isGlobalAdmin: false,
      isSupport: false,
    })
);

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type PageElementProps = { children?: React.ReactNode; state?: unknown } & Record<string, unknown>;
type PageElement = React.ReactElement<PageElementProps>;
type AsyncContent = (props: Record<string, unknown>) => Promise<React.ReactNode>;

function collectElements(node: React.ReactNode): PageElement[] {
  if (!React.isValidElement<PageElementProps>(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(collectElements)];
}

function hydratedQueries(node: React.ReactNode): unknown[] {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  return (boundary.props.state as { queries?: unknown[] }).queries ?? [];
}

function hydratedQueryData(node: React.ReactNode, key: unknown[]): unknown {
  const boundary = collectElements(node).find(element => element.type === HydrationBoundary);
  if (!boundary) throw new Error('missing HydrationBoundary');
  const client = new QueryClient();
  hydrate(client, boundary.props.state as Parameters<typeof hydrate>[1]);
  const data = client.getQueryData(key);
  client.clear();
  return data;
}

async function renderPageContent(role: string): Promise<React.ReactNode> {
  mockLayoutRole = role;
  const Page = (await import('./page')).default;
  const pageElement = await Page({ params: Promise.resolve({ id: ORG_ID }) });
  const layout = collectElements(pageElement).find(
    element => element.type === mockOrganizationByPageLayout
  );
  if (!layout) throw new Error('missing OrganizationByPageLayout');
  const rendered = mockOrganizationByPageLayout(
    layout.props as unknown as {
      render: (args: LayoutRenderArgs) => React.ReactNode;
    }
  );
  const content = collectElements(rendered).find(element => typeof element.type === 'function');
  if (!content) throw new Error('missing BYOK content');
  return await (content.type as unknown as AsyncContent)(content.props);
}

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

describe('OrganizationBYOKPage status prefetch', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    mockCreateTRPCContext.mockResolvedValue({ user: { id: 'user-1' } });
  });

  it('hydrates both connection cards and the shared-services connection for managers', async () => {
    const content = await renderPageContent('owner');

    expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({
      organizationId: ORG_ID,
      scope: 'shared_services',
    });
    expect(hydratedQueries(content)).toHaveLength(3);
    expect(
      hydratedQueryData(content, ['openAiChatGpt', 'status', { organizationId: ORG_ID }])
    ).toEqual(OPENAI_STATUS);
    expect(
      hydratedQueryData(content, ['claudeBilling', 'status', { organizationId: ORG_ID }])
    ).toEqual(CLAUDE_STATUS);
    expect(
      hydratedQueryData(content, [
        'openAiChatGpt',
        'status',
        { organizationId: ORG_ID, scope: 'shared_services' },
      ])
    ).toEqual(SHARED_STATUS);
    expect(
      collectElements(content).find(element => element.type === mockBYOKContent)?.props
    ).toMatchObject({ organizationId: ORG_ID, role: 'owner' });
  });

  it('does not prefetch the shared-services connection for members', async () => {
    const content = await renderPageContent('member');

    expect(mockOpenAiStatusQueryOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockClaudeStatusQueryOptions).toHaveBeenCalledWith({ organizationId: ORG_ID });
    expect(mockOpenAiStatusQueryOptions).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'shared_services' })
    );
    expect(hydratedQueries(content)).toHaveLength(2);
  });

  it('still renders the BYOK content when the server prefetch fails', async () => {
    mockCreateTRPCContext.mockRejectedValueOnce(new Error('context unavailable'));

    const content = await renderPageContent('owner');

    expect(mockCaptureException).toHaveBeenCalledWith(expect.any(Error));
    expect(hydratedQueries(content)).toEqual([]);
    expect(
      collectElements(content).find(element => element.type === mockBYOKContent)?.props
    ).toMatchObject({ organizationId: ORG_ID, role: 'owner' });
  });

  it('does not start status queries when the context resolves after the prefetch deadline', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-18T12:34:56.789Z') });
    try {
      let resolveContext: (ctx: Record<string, unknown>) => void = () => {};
      mockCreateTRPCContext.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveContext = resolve;
          })
      );

      const contentPromise = renderPageContent('owner');
      await jest.advanceTimersByTimeAsync(0);
      expect(mockCreateTRPCContext).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(1500);
      const content = await contentPromise;
      resolveContext({ user: { id: 'user-1' } });
      await jest.advanceTimersByTimeAsync(0);

      expect(mockCreateTRPCOptionsProxy).not.toHaveBeenCalled();
      expect(mockOpenAiStatusQueryOptions).not.toHaveBeenCalled();
      expect(mockClaudeStatusQueryOptions).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
      expect(hydratedQueries(content)).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
