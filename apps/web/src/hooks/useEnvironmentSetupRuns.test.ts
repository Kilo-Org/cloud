/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';
import type * as SetupRuns from './useEnvironmentSetupRuns';
import {
  deriveSetupRunLiveState,
  UNAVAILABLE_SETUP_RUN_LIVE_STATE,
  type SetupRunLiveState,
} from '@/lib/cloud-agent/environment-setup/live-state';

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

const rpcCalls: string[] = [];
const capturedOptions: Record<string, Record<string, unknown>> = {};
const mockData: Record<string, unknown> = {};
const mockQueryImpl: Record<string, (() => Promise<unknown>) | undefined> = {};

function queryOptionsFor(name: string, data: unknown) {
  return (input: unknown, options: Record<string, unknown> = {}) => {
    capturedOptions[name] = options;
    return {
      queryKey: [name, input],
      queryFn: async () => {
        rpcCalls.push(name);
        const impl = mockQueryImpl[name];
        if (impl) return impl();
        return name in mockData ? mockData[name] : data;
      },
      ...options,
    };
  };
}

const completedRun = {
  id: 'run-1',
  status: 'completed',
  draftEnvironmentId: 'draft-1',
  targetEnvironmentId: null,
  publishedEnvironmentId: null,
  cloudAgentSessionId: 'session-1',
  compactToken: 'token-1',
} as const;
const runningCompact = {
  id: 'run-1',
  status: 'running',
  draftEnvironmentId: 'draft-1',
  targetEnvironmentId: null,
  publishedEnvironmentId: null,
  cloudAgentSessionId: 'session-1',
  token: 'token-1',
} as const;

const mockTrpc = {
  cloudEnvironments: {
    setupRuns: {
      isEnabled: { queryOptions: queryOptionsFor('isEnabled', { enabled: true, canStart: true }) },
      get: { queryOptions: queryOptionsFor('get', completedRun) },
      getCompact: { queryOptions: queryOptionsFor('getCompact', runningCompact) },
      getBySession: { queryOptions: queryOptionsFor('getBySession', completedRun) },
      getBySessionCompact: { queryOptions: queryOptionsFor('getBySessionCompact', runningCompact) },
      listForEnvironment: { queryOptions: queryOptionsFor('listForEnvironment', []) },
      listForEnvironmentCompact: {
        queryOptions: queryOptionsFor('listForEnvironmentCompact', {
          token: 'list-token-1',
          runs: [runningCompact],
        }),
      },
      listOpen: { queryOptions: queryOptionsFor('listOpen', []) },
    },
  },
} as unknown as ReturnType<typeof useTRPC>;

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

const {
  useEnvironmentSetupEnabled,
  useEnvironmentSetupRun,
  useEnvironmentSetupRunBySession,
  useEnvironmentSetupRunsForEnvironment,
  useOpenEnvironmentSetupRuns,
  openSetupRunEnvironmentIds,
  setupRunFullQueryRefetchInterval,
} = require('./useEnvironmentSetupRuns') as typeof SetupRuns;

const activeLive: SetupRunLiveState = { available: true, transitionKey: 'working:' };

describe('environment setup run read hooks', () => {
  let root: Root;
  let queryClient: QueryClient;
  let renderFn: (() => void) | undefined;

  function Probe() {
    renderFn?.();
    return null;
  }

  function renderTree(render: () => void) {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing environment setup runs test root');
    renderFn = render;
    act(() => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });
  }

  function mount(render: () => void) {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing environment setup runs test root');
    root = createRoot(container);
    renderTree(render);
  }

  async function flush() {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    rpcCalls.length = 0;
    for (const key of Object.keys(mockData)) delete mockData[key];
    for (const key of Object.keys(mockQueryImpl)) delete mockQueryImpl[key];
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
  });

  it('starts useEnvironmentSetupRun directly without an isEnabled preflight', async () => {
    const runOptions = { organizationId: 'org-1' };
    mount(() => {
      useEnvironmentSetupRun('run-1', runOptions);
    });
    await flush();
    expect(rpcCalls).toEqual(['get']);
  });

  it('starts useEnvironmentSetupRunBySession directly without an isEnabled preflight', async () => {
    const runOptions = { organizationId: 'org-1' };
    mount(() => {
      useEnvironmentSetupRunBySession('session-1', runOptions);
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
  });

  it('starts useOpenEnvironmentSetupRuns directly without an isEnabled preflight', async () => {
    const runOptions = { organizationId: 'org-1' };
    mount(() => {
      useOpenEnvironmentSetupRuns(runOptions);
    });
    await flush();
    expect(rpcCalls).toEqual(['listOpen']);
  });

  it('polls the single open-runs query only while an open run is agent-active', async () => {
    mount(() => {
      useOpenEnvironmentSetupRuns({ organizationId: 'org-1' });
    });
    await flush();
    const refetchInterval = capturedOptions.listOpen.refetchInterval as (query: {
      state: { data?: Array<{ status: string }> };
    }) => number | false;
    expect(refetchInterval({ state: { data: [{ status: 'starting' }] } })).toBe(5000);
    expect(refetchInterval({ state: { data: [{ status: 'running' }] } })).toBe(5000);
    expect(refetchInterval({ state: { data: [{ status: 'needs_input' }] } })).toBe(5000);
    expect(refetchInterval({ state: { data: [{ status: 'verifying' }] } })).toBe(5000);
    expect(refetchInterval({ state: { data: [{ status: 'publish_conflict' }] } })).toBe(false);
    expect(refetchInterval({ state: { data: [] } })).toBe(false);
  });

  it('collects draft, target, and published environment ids from open runs', () => {
    const ids = openSetupRunEnvironmentIds([
      {
        id: 'run-1',
        status: 'running',
        draftEnvironmentId: 'draft-1',
        targetEnvironmentId: 'target-1',
        publishedEnvironmentId: 'published-1',
      },
      {
        id: 'run-2',
        status: 'needs_input',
        draftEnvironmentId: 'draft-1',
        targetEnvironmentId: null,
        publishedEnvironmentId: null,
      },
      {
        id: 'run-terminal',
        status: 'cancelled',
        draftEnvironmentId: 'cancelled-draft',
        targetEnvironmentId: 'cancelled-target',
        publishedEnvironmentId: null,
      },
    ]);
    expect([...ids].sort()).toEqual(['draft-1', 'published-1', 'target-1']);
    expect(openSetupRunEnvironmentIds(undefined).size).toBe(0);
  });

  it('starts useEnvironmentSetupRunsForEnvironment directly without an isEnabled preflight', async () => {
    const runOptions = { organizationId: 'org-1' };
    mount(() => {
      useEnvironmentSetupRunsForEnvironment('environment-1', runOptions);
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironment']);
    expect(capturedOptions.listForEnvironmentCompact).toMatchObject({
      staleTime: 5000,
      initialData: { token: '', runs: [] },
    });
  });

  it('issues zero RPCs for null identifiers and does not call isEnabled', async () => {
    mount(() => {
      useEnvironmentSetupRun(null, { organizationId: 'org-1' });
      useEnvironmentSetupRunBySession(null, { organizationId: 'org-1', liveState: activeLive });
      useEnvironmentSetupRunsForEnvironment(null, { organizationId: 'org-1' });
      useOpenEnvironmentSetupRuns({ organizationId: 'org-1', enabled: false });
    });
    await flush();
    expect(rpcCalls).toEqual([]);
  });

  it('issues zero RPCs when disabled', async () => {
    const disabled = { organizationId: 'org-1', enabled: false };
    mount(() => {
      useEnvironmentSetupRun('run-1', disabled);
      useEnvironmentSetupRunBySession('session-1', { ...disabled, liveState: activeLive });
      useEnvironmentSetupRunsForEnvironment('environment-1', disabled);
      useOpenEnvironmentSetupRuns(disabled);
    });
    await flush();
    expect(rpcCalls).toEqual([]);
  });

  it('keeps useEnvironmentSetupEnabled exported with its isEnabled query', async () => {
    let data: { enabled: boolean; canStart: boolean } | undefined;
    mount(() => {
      const result = useEnvironmentSetupEnabled({ organizationId: 'org-1' });
      data = result.data;
    });
    await flush();
    expect(rpcCalls).toEqual(['isEnabled']);
    expect(data).toEqual({ enabled: true, canStart: true });
  });

  it('fetches full details initially and avoids full fetches on unchanged compact polls', async () => {
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(displayed).toEqual(completedRun);
    expect(capturedOptions.getBySessionCompact).toMatchObject({
      staleTime: 5000,
      initialData: {
        id: 'run-1',
        status: 'completed',
        draftEnvironmentId: 'draft-1',
        targetEnvironmentId: null,
        publishedEnvironmentId: null,
        cloudAgentSessionId: 'session-1',
        token: 'token-1',
      },
    });
    const compactInterval = capturedOptions.getBySessionCompact.refetchInterval as (query: {
      state: { data?: { status: string } };
    }) => number | false;
    expect(compactInterval({ state: { data: { status: 'running' } } })).toBe(5000);
    expect(compactInterval({ state: { data: { status: 'published' } } })).toBe(false);
    expect(
      setupRunFullQueryRefetchInterval({
        liveAvailable: true,
        status: 'running',
      })
    ).toBe(false);

    rpcCalls.length = 0;
    for (let tick = 0; tick < 10; tick += 1) {
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
      });
      await flush();
    }
    expect(rpcCalls.filter(name => name === 'getBySessionCompact')).toHaveLength(10);
    expect(rpcCalls.filter(name => name === 'getBySession')).toHaveLength(0);
  });

  it('refetches full details when the compact change token changes', async () => {
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(displayed).toEqual(completedRun);

    mockData.getBySessionCompact = { ...runningCompact, token: 'token-2' };
    mockData.getBySession = {
      id: 'run-1',
      status: 'running',
      environmentName: 'Updated environment',
      compactToken: 'token-2',
    };
    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySessionCompact', 'getBySession']);
    expect(displayed).toEqual({
      id: 'run-1',
      status: 'running',
      environmentName: 'Updated environment',
      compactToken: 'token-2',
    });
  });

  it('refreshes full details on live transitions and not on unchanged healthy ticks', async () => {
    let live: SetupRunLiveState = activeLive;
    let displayed: unknown;
    const render = () => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: live,
      }).data;
    };
    mount(render);
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);

    rpcCalls.length = 0;
    renderTree(render);
    await flush();
    expect(rpcCalls).toEqual([]);

    live = { available: true, transitionKey: 'stopped:synthetic failure' };
    mockData.getBySession = {
      id: 'run-1',
      status: 'failed',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-1',
    };
    renderTree(render);
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(displayed).toEqual(mockData.getBySession);

    rpcCalls.length = 0;
    renderTree(render);
    await flush();
    expect(rpcCalls).toEqual([]);
  });

  it('falls back to remote full-read cadence when the stream is unavailable and refreshes on recovery', async () => {
    let live: SetupRunLiveState = activeLive;
    mount(() => {
      useEnvironmentSetupRunBySession('session-1', { organizationId: 'org-1', liveState: live });
    });
    await flush();
    rpcCalls.length = 0;

    live = UNAVAILABLE_SETUP_RUN_LIVE_STATE;
    mockData.getBySession = {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-1',
    };
    renderTree(() => {
      useEnvironmentSetupRunBySession('session-1', { organizationId: 'org-1', liveState: live });
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(setupRunFullQueryRefetchInterval({ liveAvailable: false, status: 'running' })).toBe(
      5000
    );
    expect(setupRunFullQueryRefetchInterval({ liveAvailable: false, status: 'published' })).toBe(
      false
    );

    rpcCalls.length = 0;
    live = { available: true, transitionKey: 'idle:' };
    mockData.getBySessionCompact = { ...runningCompact, token: 'token-2' };
    renderTree(() => {
      useEnvironmentSetupRunBySession('session-1', { organizationId: 'org-1', liveState: live });
    });
    await flush();
    expect(rpcCalls).toContain('getBySession');
  });

  it('stops polling after a terminal transition and clears absent runs without retaining data', async () => {
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      }).data;
    });
    await flush();
    expect(displayed).toEqual(completedRun);

    mockData.getBySessionCompact = {
      ...runningCompact,
      status: 'published',
      token: 'token-published',
    };
    mockData.getBySession = {
      id: 'run-1',
      status: 'published',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-published',
    };
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(displayed).toEqual(mockData.getBySession);
    const compactInterval = capturedOptions.getBySessionCompact.refetchInterval as (query: {
      state: { data?: { status: string } };
    }) => number | false;
    expect(
      compactInterval({ state: { data: mockData.getBySessionCompact as { status: string } } })
    ).toBe(false);

    mockData.getBySessionCompact = null;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(displayed).toBeNull();
  });

  it('does not acknowledge a concurrent update from an in-flight full fetch', async () => {
    let resolveStale: ((value: unknown) => void) | undefined;
    let fullCalls = 0;
    mockQueryImpl.getBySession = () => {
      fullCalls += 1;
      if (fullCalls === 1) return Promise.resolve(completedRun);
      if (fullCalls === 2) {
        return new Promise(resolve => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve({
        id: 'run-1',
        status: 'verifying',
        draftEnvironmentId: 'draft-1',
        targetEnvironmentId: null,
        publishedEnvironmentId: null,
        cloudAgentSessionId: 'session-1',
        compactToken: 'token-2',
      });
    };
    let live: SetupRunLiveState = activeLive;
    let displayed: unknown;
    const render = () => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: live,
      }).data;
    };
    mount(render);
    await flush();
    expect(displayed).toEqual(completedRun);

    live = { available: true, transitionKey: 'stopped:synthetic failure' };
    renderTree(render);
    await flush();
    expect(displayed).toEqual(completedRun);

    mockData.getBySessionCompact = { ...runningCompact, token: 'token-2' };
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(displayed).toEqual({
      id: 'run-1',
      status: 'verifying',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-2',
    });

    await act(async () => {
      resolveStale?.({ id: 'run-1', status: 'running', compactToken: 'token-1' });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await flush();
    expect(displayed).toMatchObject({ id: 'run-1', status: 'verifying' });
  });

  it('falls back to the full read when the compact read fails', async () => {
    mockData.getBySession = {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-1',
    };
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(displayed).toEqual(mockData.getBySession);

    mockQueryImpl.getBySessionCompact = () =>
      Promise.reject(new Error('synthetic compact failure'));
    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySessionCompact', 'getBySession']);
    expect(displayed).toEqual(mockData.getBySession);
  });

  it('falls back to the full list read when the compact list read fails', async () => {
    mockData.listForEnvironment = [{ id: 'run-1', status: 'running', compactToken: 'token-1' }];
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunsForEnvironment('environment-1', {
        organizationId: 'org-1',
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironment']);
    expect(displayed).toEqual(mockData.listForEnvironment);

    mockQueryImpl.listForEnvironmentCompact = () =>
      Promise.reject(new Error('synthetic compact list failure'));
    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['listForEnvironmentCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironmentCompact', 'listForEnvironment']);
    expect(displayed).toEqual(mockData.listForEnvironment);
  });

  it('stays stable while a compact-failure fallback full read is in flight', async () => {
    const initialRun = {
      id: 'run-1',
      status: 'running',
      draftEnvironmentId: 'draft-1',
      targetEnvironmentId: null,
      publishedEnvironmentId: null,
      cloudAgentSessionId: 'session-1',
      compactToken: 'token-1',
    };
    let resolveFallback: ((value: unknown) => void) | undefined;
    let fullCalls = 0;
    mockQueryImpl.getBySession = () => {
      fullCalls += 1;
      if (fullCalls === 1) return Promise.resolve(initialRun);
      return new Promise(resolve => {
        resolveFallback = resolve;
      });
    };
    mockQueryImpl.getBySessionCompact = () =>
      Promise.reject(new Error('synthetic compact failure'));
    let renders = 0;
    let displayed: unknown;
    mount(() => {
      renders += 1;
      displayed = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(displayed).toEqual(initialRun);

    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySessionCompact', 'getBySession']);
    expect(displayed).toEqual(initialRun);
    const settledRenders = renders;
    await flush();
    expect(renders).toBe(settledRenders);
    expect(rpcCalls).toEqual(['getBySessionCompact', 'getBySession']);
    expect(displayed).toEqual(initialRun);

    await act(async () => {
      resolveFallback?.({ ...initialRun, status: 'verifying', compactToken: 'token-2' });
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await flush();
    expect(displayed).toMatchObject({ id: 'run-1', status: 'verifying', compactToken: 'token-2' });
  });

  it('stays stable while a compact-failure list fallback read is in flight', async () => {
    const initialRun = { id: 'run-1', status: 'running', compactToken: 'token-1' };
    let resolveFallback: ((value: unknown) => void) | undefined;
    let fullCalls = 0;
    mockQueryImpl.listForEnvironment = () => {
      fullCalls += 1;
      if (fullCalls === 1) return Promise.resolve([initialRun]);
      return new Promise(resolve => {
        resolveFallback = resolve;
      });
    };
    mockQueryImpl.listForEnvironmentCompact = () =>
      Promise.reject(new Error('synthetic compact list failure'));
    let renders = 0;
    let displayed: unknown;
    mount(() => {
      renders += 1;
      displayed = useEnvironmentSetupRunsForEnvironment('environment-1', {
        organizationId: 'org-1',
      }).data;
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironment']);
    expect(displayed).toEqual([initialRun]);

    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['listForEnvironmentCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironmentCompact', 'listForEnvironment']);
    expect(displayed).toEqual([initialRun]);
    const settledRenders = renders;
    await flush();
    expect(renders).toBe(settledRenders);
    expect(rpcCalls).toEqual(['listForEnvironmentCompact', 'listForEnvironment']);
    expect(displayed).toEqual([initialRun]);

    await act(async () => {
      resolveFallback?.([{ ...initialRun, status: 'verifying', compactToken: 'token-2' }]);
      await new Promise(resolve => setTimeout(resolve, 0));
    });
    await flush();
    expect(displayed).toEqual([{ ...initialRun, status: 'verifying', compactToken: 'token-2' }]);
  });

  it('resolves refetch with unwrapped setup run and list data', async () => {
    mockData.listForEnvironment = [{ id: 'run-1', status: 'running', compactToken: 'token-1' }];
    let single: ReturnType<typeof useEnvironmentSetupRunBySession> | undefined;
    let list: ReturnType<typeof useEnvironmentSetupRunsForEnvironment> | undefined;
    mount(() => {
      single = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      });
      list = useEnvironmentSetupRunsForEnvironment('environment-1', { organizationId: 'org-1' });
    });
    await flush();
    let singleData: unknown;
    let listData: unknown;
    await act(async () => {
      singleData = (await single?.refetch())?.data;
      listData = (await list?.refetch())?.data;
    });
    expect(singleData).toEqual(completedRun);
    expect(listData).toEqual([{ id: 'run-1', status: 'running', compactToken: 'token-1' }]);
  });

  it('maps promise and refetch promise results to unwrapped setup run data', async () => {
    type RawQueryResult = Record<string, unknown>;
    type PromiseBearingResult = { promise?: Promise<{ data?: unknown }> };
    type QueryObserverInstance = {
      getCurrentResult: () => RawQueryResult;
      trackProp: (key: string | symbol) => void;
      refetch: (...args: unknown[]) => Promise<RawQueryResult>;
    };
    const { QueryObserver } = requireFromHere('@tanstack/query-core') as {
      QueryObserver: {
        prototype: {
          trackResult: (result: RawQueryResult) => RawQueryResult;
          refetch: QueryObserverInstance['refetch'];
        };
      };
    };
    const originalTrackResult = QueryObserver.prototype.trackResult;
    const originalRefetch = QueryObserver.prototype.refetch;
    const resolvePendingPromises: Array<() => void> = [];
    const trackedPromises = new WeakMap<object, Promise<RawQueryResult>>();
    QueryObserver.prototype.trackResult = function (
      this: QueryObserverInstance,
      result: RawQueryResult
    ) {
      let promise = trackedPromises.get(result);
      if (!promise) {
        promise = new Promise<RawQueryResult>(resolve => {
          resolvePendingPromises.push(() => resolve(this.getCurrentResult()));
        });
        trackedPromises.set(result, promise);
      }
      return new Proxy(result, {
        get: (target, key, receiver) => {
          this.trackProp(key);
          if (key === 'promise') return promise;
          return Reflect.get(target, key, receiver);
        },
      });
    } as typeof QueryObserver.prototype.trackResult;
    QueryObserver.prototype.refetch = async function (
      this: QueryObserverInstance,
      ...args: unknown[]
    ) {
      const result = await originalRefetch.apply(this, args);
      return { ...result, promise: Promise.resolve(result) };
    } as QueryObserverInstance['refetch'];

    mockData.listForEnvironment = [{ id: 'run-1', status: 'running', compactToken: 'token-1' }];
    let single:
      | (ReturnType<typeof useEnvironmentSetupRunBySession> & PromiseBearingResult)
      | undefined;
    let list:
      | (ReturnType<typeof useEnvironmentSetupRunsForEnvironment> & PromiseBearingResult)
      | undefined;
    try {
      mount(() => {
        single = useEnvironmentSetupRunBySession('session-1', {
          organizationId: 'org-1',
          liveState: activeLive,
        });
        list = useEnvironmentSetupRunsForEnvironment('environment-1', { organizationId: 'org-1' });
      });
      await flush();
      let singleData: unknown;
      let listData: unknown;
      let refetchedSingleData: unknown;
      let refetchedListData: unknown;
      await act(async () => {
        for (const resolve of resolvePendingPromises.splice(0)) resolve();
        singleData = (await single?.promise)?.data;
        listData = (await list?.promise)?.data;
        const refetchedSingle = (await single?.refetch()) as PromiseBearingResult | undefined;
        for (const resolve of resolvePendingPromises.splice(0)) resolve();
        refetchedSingleData = (await refetchedSingle?.promise)?.data;
        const refetchedList = (await list?.refetch()) as PromiseBearingResult | undefined;
        for (const resolve of resolvePendingPromises.splice(0)) resolve();
        refetchedListData = (await refetchedList?.promise)?.data;
      });
      expect(singleData).toEqual(completedRun);
      expect(listData).toEqual([{ id: 'run-1', status: 'running', compactToken: 'token-1' }]);
      expect(refetchedSingleData).toEqual(completedRun);
      expect(refetchedListData).toEqual([
        { id: 'run-1', status: 'running', compactToken: 'token-1' },
      ]);
    } finally {
      QueryObserver.prototype.trackResult = originalTrackResult;
      QueryObserver.prototype.refetch = originalRefetch;
    }
  });

  it('resolves refetch with null data from the compact-absent branch', async () => {
    mockData.getBySession = null;
    mockData.getBySessionCompact = null;
    let query: ReturnType<typeof useEnvironmentSetupRunBySession> | undefined;
    mount(() => {
      query = useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      });
    });
    await flush();
    expect(rpcCalls).toEqual(['getBySession']);
    expect(query?.data).toBeNull();
    let refetched: unknown;
    await act(async () => {
      refetched = (await query?.refetch())?.data;
    });
    expect(refetched).toBeNull();
  });

  it('retries a failed full fetch on the next compact refresh', async () => {
    mockQueryImpl.getBySession = () => Promise.reject(new Error('synthetic full failure'));
    mount(() => {
      useEnvironmentSetupRunBySession('session-1', {
        organizationId: 'org-1',
        liveState: activeLive,
      });
    });
    await flush();
    const first = rpcCalls.filter(name => name === 'getBySession').length;
    expect(first).toBeGreaterThanOrEqual(1);
    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['getBySessionCompact'] });
    });
    await flush();
    expect(rpcCalls.filter(name => name === 'getBySession').length).toBeGreaterThanOrEqual(1);
  });

  it('refetches only the list when its compact token changes', async () => {
    mockData.listForEnvironment = [{ id: 'run-1', status: 'running', compactToken: 'token-1' }];
    let displayed: unknown;
    mount(() => {
      displayed = useEnvironmentSetupRunsForEnvironment('environment-1', {
        organizationId: 'org-1',
      }).data;
    });
    await flush();
    expect(displayed).toEqual(mockData.listForEnvironment);
    expect(rpcCalls).toEqual(['listForEnvironment']);

    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['listForEnvironmentCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironmentCompact']);

    mockData.listForEnvironmentCompact = {
      token: 'list-token-2',
      runs: [{ ...runningCompact, token: 'token-2' }],
    };
    mockData.listForEnvironment = [{ id: 'run-1', status: 'verifying', compactToken: 'token-2' }];
    rpcCalls.length = 0;
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ['listForEnvironmentCompact'] });
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironmentCompact', 'listForEnvironment']);
    expect(displayed).toEqual(mockData.listForEnvironment);
  });

  it('derives live setup state only when the stream establishes its semantics', () => {
    const base = {
      activeSessionType: 'cloud-agent',
      isReplayingLiveHistory: false,
      activity: { type: 'idle' },
      agentStatus: { type: 'idle' },
      cloudStatus: { type: 'ready' },
      preparationAttempts: [{ status: 'completed' }],
    } as const;
    expect(deriveSetupRunLiveState(base)).toEqual({ available: true, transitionKey: 'idle:' });
    expect(deriveSetupRunLiveState({ ...base, isReplayingLiveHistory: true })).toEqual(
      UNAVAILABLE_SETUP_RUN_LIVE_STATE
    );
    expect(deriveSetupRunLiveState({ ...base, agentStatus: { type: 'disconnected' } })).toEqual(
      UNAVAILABLE_SETUP_RUN_LIVE_STATE
    );
    expect(
      deriveSetupRunLiveState({
        ...base,
        preparationAttempts: [{ status: 'failed', safeError: 'synthetic setup error' }],
      })
    ).toEqual({ available: true, transitionKey: 'stopped:synthetic setup error' });
    expect(deriveSetupRunLiveState({ ...base, activity: { type: 'busy' } })).toEqual({
      available: true,
      transitionKey: 'working:',
    });
  });
});
