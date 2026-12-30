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
import { useEnvironmentBuildLogs, useEnvironmentBuildMutations } from './useCloudAgentEnvironments';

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
    const queryKey = trpc.cloudEnvironments.buildLogs.queryKey({
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    });

    const { getResult } = renderHook(trpcClient);
    await flush();

    const baseInput = {
      organizationId: ORGANIZATION_ID,
      environmentId: ENVIRONMENT_ID,
      buildId: BUILD_ID,
    };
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
    const queryKey = trpc.cloudEnvironments.buildLogs.queryKey({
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
    const queryKey = trpc.cloudEnvironments.buildLogs.queryKey({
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
