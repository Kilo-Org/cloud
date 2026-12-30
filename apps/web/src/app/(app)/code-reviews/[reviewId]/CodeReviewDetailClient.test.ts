import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { QueryClient, QueryClientProvider as ReactQueryProvider } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { createRoot as createReactRoot, Root } from 'react-dom/client';
import type { RootRouter } from '@/routers/root-router';
import type { CodeReviewStreamView as CodeReviewStreamViewComponent } from '@/components/code-reviews/CodeReviewStreamView';
import type { CodeReviewDetailClient as CodeReviewDetailClientComponent } from './CodeReviewDetailClient';

type DetailOutput = inferRouterOutputs<RootRouter>['codeReviews']['get'];
type DetailSuccess = Extract<DetailOutput, { success: true }>;
type StreamProps = ComponentProps<typeof CodeReviewStreamViewComponent>;
type DetailProps = ComponentProps<typeof CodeReviewDetailClientComponent>;

const reviewId = '00000000-0000-0000-0000-000000000000';
const timestamp = '2026-08-29T00:00:00.000Z';

const mockGetDetail = jest.fn<(input: { reviewId: string }) => Promise<DetailOutput>>();
const mockGetKey = (input: { reviewId: string }) => ['codeReviews', 'get', input.reviewId];
const mockStreamViewState: { props?: StreamProps } = {};

const mockTrpc = {
  codeReviews: {
    get: {
      queryKey: mockGetKey,
      queryOptions: (input: { reviewId: string }) => ({
        queryKey: mockGetKey(input),
        queryFn: () => mockGetDetail(input),
      }),
    },
    retrigger: {
      mutationOptions: (options: Record<string, unknown>) => ({
        mutationFn: async () => ({ success: true }),
        ...options,
      }),
    },
    cancel: {
      mutationOptions: (options: Record<string, unknown>) => ({
        mutationFn: async () => ({ success: true }),
        ...options,
      }),
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

jest.mock('@/components/code-reviews/CodeReviewStreamView', () => ({
  CodeReviewStreamView: (props: StreamProps) => {
    mockStreamViewState.props = props;
    return null;
  },
}));

jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('notFound');
  },
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children }: { href: string; children: React.ReactNode }) =>
    createElement('a', { href }, children),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    globals: Pick<typeof globalThis, 'setTimeout' | 'clearTimeout'> & { location: URL }
  ) => { window: typeof globalThis; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { setTimeout, clearTimeout, location: new URL('https://example.test/') }
  );
  const container = document.getElementById('root');
  if (!container) throw new Error('React root missing');
  const globals = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(
    Object.keys(globals).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
  );
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  return {
    container,
    cleanup: () => {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function detail(options: { status?: string; agentVersion?: string } = {}): DetailSuccess {
  return {
    success: true,
    review: {
      id: reviewId,
      pr_title: 'Review title',
      repo_full_name: 'owner/repo',
      pr_url: null,
      platform: 'github',
      pr_number: 1,
      pr_author: 'author',
      agent_version: options.agentVersion ?? 'v2',
      status: options.status ?? 'running',
      head_ref: 'head',
      base_ref: 'main',
      head_sha: '1234567890abcdef',
      created_at: timestamp,
      started_at: null,
      completed_at: null,
      model: null,
      session_id: null,
      cli_session_id: null,
      error_message: null,
      terminal_reason: null,
      review_type: 'standard',
      council_result: null,
      owned_by_organization_id: null,
      owned_by_user_id: 'user',
      total_cost_musd: null,
    },
    attempts: [],
    sessionCostMusd: null,
    containerCostMusd: null,
    tokenUsage: { input: 0, output: 0, cached: 0 },
  } as unknown as DetailSuccess;
}

async function advanceTime(milliseconds: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(milliseconds);
  });
  await act(async () => {
    await jest.advanceTimersByTimeAsync(1);
  });
}

async function settle(action: () => void = () => {}) {
  await act(async () => {
    action();
  });
  await advanceTime(1);
  await advanceTime(1);
}

describe('CodeReviewDetailClient', () => {
  let dom: ReturnType<typeof installDom>;
  let root: Root;
  let queryClient: QueryClient;
  let QueryClientProvider: typeof ReactQueryProvider;
  let createRoot: typeof createReactRoot;
  let CodeReviewDetailClient: typeof CodeReviewDetailClientComponent;

  async function render(detailProps: Partial<DetailProps> = {}) {
    await settle(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(CodeReviewDetailClient, { reviewId, ...detailProps })
        )
      )
    );
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockStreamViewState.props = undefined;
    mockGetDetail.mockReset();
    dom = installDom();
    const reactQuery = await import('@tanstack/react-query');
    expect(reactQuery.isServer).toBe(false);
    QueryClientProvider = reactQuery.QueryClientProvider;
    queryClient = new reactQuery.QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
    ({ createRoot } = await import('react-dom/client'));
    ({ CodeReviewDetailClient } = await import('./CodeReviewDetailClient'));
    root = createRoot(dom.container);
  });

  afterEach(() => {
    try {
      act(() => root?.unmount());
      queryClient?.clear();
    } finally {
      try {
        dom?.cleanup();
      } finally {
        jest.clearAllTimers();
        jest.useRealTimers();
      }
    }
  });

  it('replaces the 5s detail poll with transition refreshes and a slow fallback for in-flight v2 reviews', async () => {
    let serverStatus = 'queued';
    mockGetDetail.mockImplementation(async () => detail({ status: serverStatus }));
    await render();

    expect(mockGetDetail).toHaveBeenCalledTimes(1);
    expect(mockStreamViewState.props).toBeDefined();
    expect(mockStreamViewState.props).toMatchObject({
      reviewStatusHint: 'queued',
      agentVersionHint: 'v2',
      organizationIdHint: undefined,
      isOrganizationReviewHint: false,
    });

    await settle(() => mockStreamViewState.props?.onStatusChange?.('queued'));
    await advanceTime(14_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(1);

    await advanceTime(17_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(2);

    serverStatus = 'running';
    await settle(() => mockStreamViewState.props?.onStatusChange?.('running'));
    expect(mockGetDetail).toHaveBeenCalledTimes(3);

    await advanceTime(14_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(3);

    serverStatus = 'completed';
    await settle(() => mockStreamViewState.props?.onStatusChange?.('completed'));
    expect(mockGetDetail).toHaveBeenCalledTimes(4);

    await advanceTime(60_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(4);
  });

  it('keeps the slow fallback poll when a transition invalidation reads a stale parent status', async () => {
    let serverStatus = 'running';
    mockGetDetail.mockImplementation(async () => detail({ status: serverStatus }));
    await render();
    expect(mockGetDetail).toHaveBeenCalledTimes(1);

    await settle(() => mockStreamViewState.props?.onStatusChange?.('completed'));
    expect(mockGetDetail).toHaveBeenCalledTimes(2);

    await advanceTime(14_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(2);

    serverStatus = 'completed';
    await advanceTime(17_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(3);
  });

  it('keeps the slow fallback poll after a transient failed detail refetch', async () => {
    let serverStatus = 'running';
    let failNext = false;
    mockGetDetail.mockImplementation(async () => {
      if (failNext) {
        return { success: false, error: 'Temporarily unavailable.' } as unknown as DetailOutput;
      }
      return detail({ status: serverStatus });
    });
    await render();
    expect(mockGetDetail).toHaveBeenCalledTimes(1);

    failNext = true;
    serverStatus = 'completed';
    await settle(() => mockStreamViewState.props?.onStatusChange?.('completed'));
    expect(mockGetDetail).toHaveBeenCalledTimes(2);

    await advanceTime(14_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(2);

    failNext = false;
    await advanceTime(17_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(3);
  });

  it.each(['completed', 'failed', 'cancelled', 'interrupted'])(
    'invalidates the detail once when stream status reaches %s',
    async terminalStatus => {
      let serverStatus = 'running';
      mockGetDetail.mockImplementation(async () => detail({ status: serverStatus }));
      await render();
      expect(mockGetDetail).toHaveBeenCalledTimes(1);

      serverStatus = terminalStatus;
      await settle(() => mockStreamViewState.props?.onStatusChange?.(terminalStatus));
      expect(mockGetDetail).toHaveBeenCalledTimes(2);

      await settle(() => mockStreamViewState.props?.onStatusChange?.(terminalStatus));
      await advanceTime(35_000);
      expect(mockGetDetail).toHaveBeenCalledTimes(2);
    }
  );

  it('does not refetch on mount when an already-terminal review reports the same status', async () => {
    mockGetDetail.mockResolvedValue(detail({ status: 'completed' }));
    await render();
    expect(mockGetDetail).toHaveBeenCalledTimes(1);

    await settle(() => mockStreamViewState.props?.onStatusChange?.('completed'));
    await advanceTime(35_000);
    expect(mockGetDetail).toHaveBeenCalledTimes(1);
  });

  it('keeps the 5s fallback poll for pending reviews', async () => {
    mockGetDetail.mockResolvedValue(detail({ status: 'pending' }));
    await render();
    expect(mockGetDetail).toHaveBeenCalledTimes(1);
    expect(mockStreamViewState.props).toBeUndefined();

    await advanceTime(5000);
    expect(mockGetDetail).toHaveBeenCalledTimes(2);
    await advanceTime(5000);
    expect(mockGetDetail).toHaveBeenCalledTimes(3);
  });

  it('keeps the 5s fallback poll for legacy non-v2 in-flight reviews', async () => {
    mockGetDetail.mockResolvedValue(detail({ status: 'running', agentVersion: 'v1' }));
    await render();
    expect(mockGetDetail).toHaveBeenCalledTimes(1);
    expect(mockStreamViewState.props).toBeDefined();

    await advanceTime(5000);
    expect(mockGetDetail).toHaveBeenCalledTimes(2);
    await advanceTime(5000);
    expect(mockGetDetail).toHaveBeenCalledTimes(3);
  });

  it('renders GitLab clone-failure guidance and integration settings alongside Retry', async () => {
    const base = detail({ status: 'failed' });
    mockGetDetail.mockResolvedValue({
      ...base,
      review: {
        ...base.review,
        platform: 'gitlab',
        terminal_reason: 'repository_clone_failed',
        owned_by_organization_id: 'org-1',
      },
    } as DetailOutput);
    await render();

    const text = dom.container.textContent ?? '';
    expect(text).toContain('Repository clone failed');
    expect(text).toContain('GitLab integration has access');
    const settingsLink = Array.from(dom.container.querySelectorAll('a')).find(anchor =>
      anchor.textContent?.includes('GitLab integration settings')
    );
    expect(settingsLink?.getAttribute('href')).toBe('/organizations/org-1/integrations/gitlab');
    expect(
      Array.from(dom.container.querySelectorAll('button')).some(button =>
        button.textContent?.includes('Retry')
      )
    ).toBe(true);
  });

  it('renders review timestamps in UTC so server and browser markup match', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      mockGetDetail.mockResolvedValue({
        ...detail({ status: 'completed' }),
        review: {
          ...detail({ status: 'completed' }).review,
          started_at: timestamp,
          completed_at: timestamp,
        },
      } as DetailOutput);
      await render();

      const text = dom.container.textContent ?? '';
      expect(text).toContain('Aug 29, 2026 00:00:00');
      expect(text).not.toContain('Aug 28, 2026');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  it('passes available ownership, version, and status hints to the stream view', async () => {
    const base = detail({ status: 'completed', agentVersion: 'v1' });
    mockGetDetail.mockResolvedValue({
      ...base,
      review: {
        ...base.review,
        status: 'completed',
        agent_version: 'v1',
        owned_by_organization_id: 'org-1',
      },
      attempts: [
        {
          id: '00000000-0000-4000-8000-000000000001',
          attempt_number: 1,
          status: 'completed',
        },
      ],
    } as unknown as DetailOutput);
    await render();

    expect(mockStreamViewState.props).toMatchObject({
      reviewStatusHint: 'completed',
      agentVersionHint: 'v1',
      organizationIdHint: 'org-1',
      isOrganizationReviewHint: true,
      attempts: [
        expect.objectContaining({
          id: '00000000-0000-4000-8000-000000000001',
          status: 'completed',
        }),
      ],
    });
  });
});
