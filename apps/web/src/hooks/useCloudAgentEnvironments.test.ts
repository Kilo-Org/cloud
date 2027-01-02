/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { EnvironmentBuildLogs } from '@cloud-agent-shared/environment-build-status';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import type * as CloudAgentEnvironmentsModule from './useCloudAgentEnvironments';

const mockViewerState: {
  status: string;
  id?: string;
  kiloUserId?: string;
} = { status: 'authenticated', id: 'viewer-1', kiloUserId: 'viewer-1' };
const mockUtsState: { viewerSession: string | null; identityReset: number } = {
  viewerSession: 'session-a',
  identityReset: 0,
};

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => mockViewerState,
  useUtsBrowserStatus: () => mockUtsState,
}));

const { useEnvironmentBuildLogs, useEnvironmentBuildMutations } = createRequire(__filename)(
  './useCloudAgentEnvironments'
) as typeof CloudAgentEnvironmentsModule;

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};
const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const ENVIRONMENT_ID = '00000000-0000-4000-8000-000000000010';
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000020';
const BUILD_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_BUILD_ID = '00000000-0000-4000-8000-000000000002';
const VIEWER_SCOPE_A = 'viewer-1:session-a:0';

function scopedBuildLogsKey(
  trpc: {
    cloudEnvironments: {
      buildLogs: {
        queryKey: (input: {
          organizationId?: string;
          environmentId: string;
          buildId: string;
        }) => readonly unknown[];
      };
    };
  },
  input: { organizationId: string; environmentId: string; buildId: string },
  viewerScope = VIEWER_SCOPE_A
) {
  return [...trpc.cloudEnvironments.buildLogs.queryKey(input), viewerScope];
}

function logLines(start: number, count: number) {
  return Array.from({ length: count }, (_, offset) => ({
    seq: start + offset,
    text: `line ${start + offset}`,
  }));
}

function logsResponse(overrides: Partial<EnvironmentBuildLogs> = {}): EnvironmentBuildLogs {
  return {
    buildId: BUILD_ID,
    lines: [],
    nextCursor: 0,
    truncated: false,
    complete: false,
    ...overrides,
  };
}

function createBuildLogsClient(responses: EnvironmentBuildLogs[]) {
  const calls: Array<Record<string, unknown>> = [];
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () =>
        ({ op }) =>
          observable(observer => {
            if (op.path !== 'cloudEnvironments.buildLogs') {
              observer.next({ result: { data: { success: true } } });
              observer.complete();
              return;
            }
            calls.push(op.input as Record<string, unknown>);
            const data = responses.shift();
            if (!data) {
              observer.error(new TRPCClientError<RootRouter>('Unexpected buildLogs request'));
              return;
            }
            observer.next({ result: { data } });
            observer.complete();
          }),
    ],
  });
  return { trpcClient, calls };
}

async function flush() {
  for (let index = 0; index < 4; index += 1) {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  }
}

describe('useEnvironmentBuildLogs', () => {
  let queryClient: QueryClient;
  let root: Root | undefined;

  beforeEach(() => {
    mockViewerState.status = 'authenticated';
    mockViewerState.id = 'viewer-1';
    mockViewerState.kiloUserId = 'viewer-1';
    mockUtsState.viewerSession = 'session-a';
    mockUtsState.identityReset = 0;
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    queryClient.clear();
  });

  function getRefetchInterval(queryKey: readonly unknown[]) {
    const query = queryClient.getQueryCache().find({ queryKey });
    if (!query) throw new Error('Build logs query missing');
    const observers = (
      query as unknown as {
        observers: Array<{ options: { refetchInterval?: unknown } }>;
      }
    ).observers;
    const interval = observers[0]?.options.refetchInterval;
    if (typeof interval === 'function') {
      return (interval as (current: unknown) => number | false | undefined)(query);
    }
    return interval as number | false | undefined;
  }

  function renderHook(trpcClient: TRPCClient<RootRouter>, live = false) {
    let latest: ReturnType<typeof useEnvironmentBuildLogs> | undefined;
    function Probe({ live: currentLive = live }: { live?: boolean }) {
      latest = useEnvironmentBuildLogs(ENVIRONMENT_ID, BUILD_ID, {
        organizationId: ORGANIZATION_ID,
        live: currentLive,
      });
      return null;
    }
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing build logs test root');
    root = createRoot(container);
    act(() => {
      root?.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Probe) })
        )
      );
    });
    const getResult = () => {
      if (!latest) throw new Error('Hook did not render');
      return latest;
    };
    const setLive = (nextLive: boolean) => {
      act(() => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(TRPCProvider, {
              trpcClient,
              queryClient,
              children: createElement(Probe, { live: nextLive }),
            })
          )
        );
      });
    };
    return { getResult, setLive };
  }

  it('fetches cursorless first and merges cursor pages into the latest 500 lines', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 400),
      nextCursor: 400,
    });
    const secondPage = logsResponse({
      lines: logLines(401, 400),
      nextCursor: 800,
      truncated: true,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([firstPage, secondPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const baseInput = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const queryKey = scopedBuildLogsKey(trpc, baseInput);

    const { getResult } = renderHook(trpcClient);
    await flush();
    expect(calls).toEqual([baseInput]);
    expect(getResult().data).toEqual(firstPage);
    expect(getRefetchInterval(queryKey)).toBe(3_000);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
    });

    expect(calls).toEqual([baseInput, { ...baseInput, cursor: 400 }]);
    const merged = queryClient.getQueryData<EnvironmentBuildLogs>(queryKey);
    expect(merged?.lines).toEqual(logLines(301, 500));
    expect(merged?.nextCursor).toBe(800);
    expect(merged?.truncated).toBe(true);
    expect(merged?.complete).toBe(true);
  });

  it('ignores a cached response from another build', async () => {
    const firstPage = logsResponse({
      buildId: OTHER_BUILD_ID,
      lines: logLines(1, 2),
      nextCursor: 2,
      complete: true,
    });
    const latestPage = logsResponse({
      lines: logLines(10, 2),
      nextCursor: 12,
    });
    const { trpcClient, calls } = createBuildLogsClient([latestPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const queryKey = scopedBuildLogsKey(trpc, {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    });
    queryClient.setQueryData(queryKey, firstPage);

    const { getResult } = renderHook(trpcClient);
    await flush();

    expect(calls).toEqual([
      {
        organizationId: ORGANIZATION_ID,
        environmentId: ENVIRONMENT_ID,
        buildId: BUILD_ID,
      },
    ]);
    expect(getResult().data).toEqual(latestPage);
  });

  it('polls until the response is complete even after live turns false', async () => {
    const runningPage = logsResponse({
      lines: logLines(1, 5),
      nextCursor: 5,
    });
    const completePage = logsResponse({
      lines: [],
      nextCursor: 5,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([runningPage, completePage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const queryKey = scopedBuildLogsKey(trpc, {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    });

    const { setLive } = renderHook(trpcClient, true);
    await flush();

    expect(calls).toHaveLength(1);
    expect(getRefetchInterval(queryKey)).toBe(3_000);

    setLive(false);
    expect(getRefetchInterval(queryKey)).toBe(3_000);

    await act(async () => {
      await queryClient.refetchQueries({ queryKey, exact: true });
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
      cursor: 5,
    });
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(queryKey)).toEqual({
      ...completePage,
      lines: runningPage.lines,
    });
    expect(getRefetchInterval(queryKey)).toBe(false);
  });

  it('isolates build-log caches by viewer and never merges another viewer lines', async () => {
    const viewerAPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
    });
    const viewerBPage = logsResponse({
      lines: logLines(10, 2),
      nextCursor: 12,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([viewerAPage, viewerBPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const viewerAKey = scopedBuildLogsKey(trpc, input, 'viewer-1:session-a:0');

    const { setLive } = renderHook(trpcClient);
    await flush();
    expect(calls).toEqual([input]);
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(viewerAKey)?.lines).toEqual(
      logLines(1, 2)
    );

    mockViewerState.id = 'viewer-2';
    mockViewerState.kiloUserId = 'viewer-2';
    setLive(true);
    await flush();

    const viewerBKey = scopedBuildLogsKey(trpc, input, 'viewer-2:session-a:0');
    expect(calls).toEqual([input, input]);
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(viewerBKey)?.lines).toEqual(
      logLines(10, 2)
    );
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(viewerAKey)).toBeUndefined();
  });

  it('keeps cached build logs while viewer identity is unavailable, clears on sign-out', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([firstPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const queryKey = scopedBuildLogsKey(trpc, input);
    const { getResult, setLive } = renderHook(trpcClient);
    await flush();
    expect(getResult().data?.lines).toEqual(logLines(1, 2));
    expect(calls).toEqual([input]);

    mockViewerState.id = undefined;
    mockViewerState.kiloUserId = undefined;
    setLive(true);
    await flush();
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(queryKey)?.lines).toEqual(logLines(1, 2));
    expect(getResult().data?.lines).toEqual(logLines(1, 2));

    mockViewerState.status = 'unauthenticated';
    setLive(false);
    await flush();
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(queryKey)).toBeUndefined();
    expect(getResult().data).toBeUndefined();
  });

  it('keeps a shared scoped build-log entry when sibling hooks switch viewer session', async () => {
    const sessionAPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
      complete: true,
    });
    const sessionBPage = logsResponse({
      lines: logLines(10, 2),
      nextCursor: 12,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([sessionAPage, sessionBPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    let latest: Array<ReturnType<typeof useEnvironmentBuildLogs>> = [];
    function Probe({ tick = 0 }: { tick?: number }) {
      latest = [
        useEnvironmentBuildLogs(ENVIRONMENT_ID, BUILD_ID, {
          organizationId: ORGANIZATION_ID,
        }),
        useEnvironmentBuildLogs(ENVIRONMENT_ID, BUILD_ID, {
          organizationId: ORGANIZATION_ID,
        }),
      ] as Array<ReturnType<typeof useEnvironmentBuildLogs>>;
      return createElement('span', { 'data-tick': tick });
    }
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing build logs test root');
    root = createRoot(container);
    const renderProbe = (tick: number) => {
      act(() => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(TRPCProvider, {
              trpcClient,
              queryClient,
              children: createElement(Probe, { tick }),
            })
          )
        );
      });
    };
    renderProbe(0);
    await flush();
    expect(calls).toEqual([input]);
    expect(latest.map(result => result.data?.lines)).toEqual([logLines(1, 2), logLines(1, 2)]);

    mockUtsState.viewerSession = 'session-b';
    renderProbe(1);
    await flush();

    const sessionBKey = scopedBuildLogsKey(trpc, input, 'viewer-1:session-b:0');
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(sessionBKey)?.lines).toEqual(
      logLines(10, 2)
    );
    expect(latest.map(result => result.data?.lines)).toEqual([logLines(10, 2), logLines(10, 2)]);
    expect(latest.map(result => result.status)).toEqual(['success', 'success']);
  });

  it('keeps distinct sibling build-log entries for the active viewer session on switch', async () => {
    const secondEnvironmentId = '00000000-0000-4000-8000-000000000003';
    const secondBuildId = '00000000-0000-4000-8000-000000000004';
    const inputA = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const inputB = {
      organizationId: ORGANIZATION_ID,
      environmentId: secondEnvironmentId,
      buildId: secondBuildId,
    };
    const responses = [
      logsResponse({ buildId: BUILD_ID, lines: logLines(1, 2), nextCursor: 2, complete: true }),
      logsResponse({
        buildId: secondBuildId,
        lines: logLines(20, 2),
        nextCursor: 22,
        complete: true,
      }),
      logsResponse({ buildId: BUILD_ID, lines: logLines(10, 2), nextCursor: 12, complete: true }),
      logsResponse({
        buildId: secondBuildId,
        lines: logLines(30, 2),
        nextCursor: 32,
        complete: true,
      }),
    ];
    const { trpcClient } = createBuildLogsClient(responses);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    let latest: Array<ReturnType<typeof useEnvironmentBuildLogs>> = [];
    function Probe({ tick = 0 }: { tick?: number }) {
      latest = [
        useEnvironmentBuildLogs(ENVIRONMENT_ID, BUILD_ID, {
          organizationId: ORGANIZATION_ID,
        }),
        useEnvironmentBuildLogs(secondEnvironmentId, secondBuildId, {
          organizationId: ORGANIZATION_ID,
        }),
      ] as Array<ReturnType<typeof useEnvironmentBuildLogs>>;
      return createElement('span', { 'data-tick': tick });
    }
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing build logs test root');
    root = createRoot(container);
    const renderProbe = (tick: number) => {
      act(() => {
        root?.render(
          createElement(
            QueryClientProvider,
            { client: queryClient },
            createElement(TRPCProvider, {
              trpcClient,
              queryClient,
              children: createElement(Probe, { tick }),
            })
          )
        );
      });
    };
    renderProbe(0);
    await flush();
    expect(latest.map(result => result.status)).toEqual(['success', 'success']);

    mockUtsState.viewerSession = 'session-b';
    renderProbe(1);
    await flush();

    const oldKeyA = scopedBuildLogsKey(trpc, inputA, 'viewer-1:session-a:0');
    const oldKeyB = scopedBuildLogsKey(trpc, inputB, 'viewer-1:session-a:0');
    const newKeyA = scopedBuildLogsKey(trpc, inputA, 'viewer-1:session-b:0');
    const newKeyB = scopedBuildLogsKey(trpc, inputB, 'viewer-1:session-b:0');
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(oldKeyA)).toBeUndefined();
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(oldKeyB)).toBeUndefined();
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(newKeyA)?.lines).toEqual(logLines(10, 2));
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(newKeyB)?.lines).toEqual(logLines(30, 2));
    expect(latest.map(result => result.status)).toEqual(['success', 'success']);
  });

  it('does not commit a mid-flight delta when the scoped entry is evicted', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 5),
      nextCursor: 5,
    });
    const secondPage = logsResponse({
      lines: logLines(6, 5),
      nextCursor: 10,
      complete: true,
    });
    const fullPage = logsResponse({
      lines: logLines(1, 10),
      nextCursor: 10,
      complete: true,
    });
    const pending = Promise.withResolvers<EnvironmentBuildLogs>();
    const calls: Array<Record<string, unknown>> = [];
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () =>
          ({ op }) =>
            observable(observer => {
              if (op.path !== 'cloudEnvironments.buildLogs') {
                observer.next({ result: { data: { success: true } } });
                observer.complete();
                return;
              }
              calls.push(op.input as Record<string, unknown>);
              if (calls.length === 1) {
                observer.next({ result: { data: firstPage } });
                observer.complete();
                return;
              }
              if (calls.length === 2) {
                void pending.promise.then(data => {
                  observer.next({ result: { data } });
                  observer.complete();
                });
                return;
              }
              observer.next({ result: { data: fullPage } });
              observer.complete();
            }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const queryKey = scopedBuildLogsKey(trpc, input);

    renderHook(trpcClient);
    await flush();
    expect(calls).toHaveLength(1);

    let refetchPromise: Promise<void> | undefined;
    await act(async () => {
      refetchPromise = queryClient.refetchQueries({ queryKey, exact: true });
      await Promise.resolve();
    });
    await flush();
    expect(calls).toHaveLength(2);
    queryClient.getQueryCache().find({ queryKey })?.setState({ data: undefined });
    await act(async () => {
      pending.resolve(secondPage);
      await refetchPromise;
      await Promise.resolve();
    });
    await flush();

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(input);
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(queryKey)?.lines).toEqual(
      logLines(1, 10)
    );
  });

  it('stops polling and clears cached build logs on peer sign-out', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
    });
    const { trpcClient } = createBuildLogsClient([firstPage]);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const queryKey = scopedBuildLogsKey(trpc, input);
    const { getResult } = renderHook(trpcClient, true);
    await flush();
    expect(getResult().data?.lines).toEqual(logLines(1, 2));
    expect(getRefetchInterval(queryKey)).toBe(3_000);
    const logsQuery = queryClient.getQueryCache().find({ queryKey });
    const observer = (
      logsQuery as unknown as {
        observers: Array<{ options: { refetchInterval?: unknown } }>;
      }
    ).observers[0];
    const observerRefetchInterval = () => {
      const interval = observer?.options.refetchInterval;
      return typeof interval === 'function'
        ? (interval as (current: unknown) => number | false | undefined)(logsQuery)
        : interval;
    };
    expect(observerRefetchInterval()).toBe(3_000);

    const event = new dom.window.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      storageArea: null,
    });
    await act(async () => {
      dom.window.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(queryClient.getQueryData<EnvironmentBuildLogs>(queryKey)).toBeUndefined();
    expect(getResult().data).toBeUndefined();
    expect(queryClient.getQueryCache().find({ queryKey })).toBeUndefined();
    expect(observerRefetchInterval()).toBe(false);
  });

  it('resumes fetching when a peer sign-out is followed by a direct session replacement', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
      complete: true,
    });
    const secondPage = logsResponse({
      lines: logLines(10, 2),
      nextCursor: 12,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([firstPage, secondPage]);
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };

    const { getResult, setLive } = renderHook(trpcClient);
    await flush();
    expect(calls).toEqual([input]);

    const event = new dom.window.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      storageArea: null,
    });
    await act(async () => {
      dom.window.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(getResult().data).toBeUndefined();

    mockUtsState.viewerSession = 'session-b';
    setLive(true);
    await flush();

    expect(calls).toEqual([input, input]);
    expect(getResult().data?.lines).toEqual(logLines(10, 2));
  });

  it('resumes fetching when a peer sign-out is followed by an identity-reset revalidation', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 2),
      nextCursor: 2,
      complete: true,
    });
    const secondPage = logsResponse({
      lines: logLines(10, 2),
      nextCursor: 12,
      complete: true,
    });
    const { trpcClient, calls } = createBuildLogsClient([firstPage, secondPage]);
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };

    const { getResult, setLive } = renderHook(trpcClient);
    await flush();
    expect(calls).toEqual([input]);

    const event = new dom.window.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      storageArea: null,
    });
    await act(async () => {
      dom.window.dispatchEvent(event);
      await Promise.resolve();
    });
    expect(getResult().data).toBeUndefined();

    mockUtsState.identityReset = 1;
    setLive(true);
    await flush();

    expect(calls).toEqual([input, input]);
    expect(getResult().data?.lines).toEqual(logLines(10, 2));
  });

  it('does not reload the full log after a canceled delta request resolves', async () => {
    const firstPage = logsResponse({
      lines: logLines(1, 5),
      nextCursor: 5,
    });
    const secondPage = logsResponse({
      lines: logLines(6, 5),
      nextCursor: 10,
      complete: true,
    });
    const fullPage = logsResponse({
      lines: logLines(1, 10),
      nextCursor: 10,
      complete: true,
    });
    const pending = Promise.withResolvers<EnvironmentBuildLogs>();
    const calls: Array<Record<string, unknown>> = [];
    const trpcClient = createTRPCClient<RootRouter>({
      links: [
        () =>
          ({ op }) =>
            observable(observer => {
              if (op.path !== 'cloudEnvironments.buildLogs') {
                observer.next({ result: { data: { success: true } } });
                observer.complete();
                return;
              }
              calls.push(op.input as Record<string, unknown>);
              if (calls.length === 1) {
                observer.next({ result: { data: firstPage } });
                observer.complete();
                return;
              }
              if (calls.length === 2) {
                void pending.promise.then(data => {
                  observer.next({ result: { data } });
                  observer.complete();
                });
                return;
              }
              observer.next({ result: { data: fullPage } });
              observer.complete();
            }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const input = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
    const queryKey = scopedBuildLogsKey(trpc, input);

    renderHook(trpcClient);
    await flush();
    expect(calls).toHaveLength(1);

    let refetchPromise: Promise<void> | undefined;
    await act(async () => {
      refetchPromise = queryClient.refetchQueries({ queryKey, exact: true });
      await Promise.resolve();
    });
    await flush();
    expect(calls).toHaveLength(2);

    const event = new dom.window.Event('storage');
    Object.assign(event, {
      key: 'nextauth.message',
      newValue: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      storageArea: null,
    });
    await act(async () => {
      dom.window.dispatchEvent(event);
      await Promise.resolve();
    });
    await act(async () => {
      pending.resolve(secondPage);
      await refetchPromise;
      await Promise.resolve();
    });
    await flush();

    expect(calls).toHaveLength(2);
  });
});

it('starts build logs invalidation before awaiting build status invalidation', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          observer.next({ result: { data: { success: true } } });
          observer.complete();
        }),
    ],
  });
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const buildStatusKey = trpc.cloudEnvironments.buildStatus.queryKey();
  const buildLogsKey = trpc.cloudEnvironments.buildLogs.queryKey();

  let releaseBuildStatus!: () => void;
  const buildStatusInvalidation = new Promise<void>(resolve => {
    releaseBuildStatus = resolve;
  });
  const invalidatedKeys: unknown[] = [];
  const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries').mockImplementation(options => {
    const key = options?.queryKey;
    invalidatedKeys.push(key);
    if (JSON.stringify(key) === JSON.stringify(buildStatusKey)) {
      return buildStatusInvalidation;
    }
    return Promise.resolve();
  });

  let requestBuild: ReturnType<typeof useEnvironmentBuildMutations>['requestBuild'] | undefined;
  function Builds() {
    requestBuild = useEnvironmentBuildMutations().requestBuild;
    return null;
  }
  const element = createElement(
    QueryClientProvider,
    { client: queryClient },
    createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Builds) })
  );

  try {
    renderToStaticMarkup(element);
    if (!requestBuild) throw new Error('Build mutation was not registered');

    const request = requestBuild({
      environmentId: 'env-1',
      expectedRevision: 1,
    });

    // Let the mutation settle and its onSettled invalidation start.
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(invalidatedKeys).toEqual([buildStatusKey, buildLogsKey]);

    releaseBuildStatus();
    await request;
  } finally {
    releaseBuildStatus();
    invalidateSpy.mockRestore();
    queryClient.clear();
  }
});
