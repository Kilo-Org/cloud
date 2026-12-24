/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';
import type * as SetupRuns from './useEnvironmentSetupRuns';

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
let openStatusesData: unknown[] = [];

function queryOptionsFor(name: string, data: unknown) {
  return (input: unknown, options: Record<string, unknown> = {}) => {
    capturedOptions[name] = options;
    return {
      queryKey: [name, input],
      queryFn: async () => {
        rpcCalls.push(name);
        return name === 'listOpenStatuses' ? openStatusesData : data;
      },
      ...options,
    };
  };
}

const mockTrpc = {
  cloudEnvironments: {
    setupRuns: {
      isEnabled: { queryOptions: queryOptionsFor('isEnabled', { enabled: true, canStart: true }) },
      get: { queryOptions: queryOptionsFor('get', { status: 'completed' }) },
      getBySession: { queryOptions: queryOptionsFor('getBySession', { status: 'completed' }) },
      listForEnvironment: { queryOptions: queryOptionsFor('listForEnvironment', []) },
      listOpenStatuses: { queryOptions: queryOptionsFor('listOpenStatuses', []) },
    },
  },
} as unknown as ReturnType<typeof useTRPC>;

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

const {
  useEnvironmentSetupEnabled,
  useEnvironmentSetupRun,
  useEnvironmentSetupRunBySession,
  useEnvironmentSetupRunsForEnvironment,
  useOpenEnvironmentSetupRunStatuses,
} = require('./useEnvironmentSetupRuns') as typeof SetupRuns;

describe('environment setup run read hooks', () => {
  let root: Root;
  let queryClient: QueryClient;

  function mount(render: () => void) {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing environment setup runs test root');
    root = createRoot(container);
    function Probe() {
      render();
      return null;
    }
    act(() => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
      );
    });
  }

  async function flush() {
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
  }

  beforeEach(() => {
    rpcCalls.length = 0;
    openStatusesData = [];
    for (const key of Object.keys(capturedOptions)) delete capturedOptions[key];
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

  it('starts useEnvironmentSetupRunsForEnvironment directly without an isEnabled preflight', async () => {
    const runOptions = { organizationId: 'org-1' };
    mount(() => {
      useEnvironmentSetupRunsForEnvironment('environment-1', runOptions);
    });
    await flush();
    expect(rpcCalls).toEqual(['listForEnvironment']);
  });

  it('starts useOpenEnvironmentSetupRunStatuses directly and polls only for agent-active statuses', async () => {
    openStatusesData = [
      {
        id: 'run-1',
        status: 'running',
        targetEnvironmentId: 'environment-1',
        draftEnvironmentId: null,
        publishedEnvironmentId: null,
      },
    ];
    mount(() => {
      useOpenEnvironmentSetupRunStatuses({ organizationId: 'org-1' });
    });
    await flush();
    expect(rpcCalls).toEqual(['listOpenStatuses']);
    const refetchInterval = capturedOptions.listOpenStatuses?.refetchInterval as
      | ((query: { state: { data?: Array<{ status: string }> } }) => unknown)
      | undefined;
    expect(typeof refetchInterval).toBe('function');
    expect(refetchInterval?.({ state: { data: [] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: [{ status: 'publish_conflict' }] } })).toBe(false);
    expect(refetchInterval?.({ state: { data: [{ status: 'failed' }] } })).toBe(false);
    expect(
      refetchInterval?.({
        state: { data: [{ status: 'publish_conflict' }, { status: 'running' }] },
      })
    ).toBe(5000);
    expect(refetchInterval?.({ state: { data: [{ status: 'starting' }] } })).toBe(5000);
  });

  it('issues zero RPCs for null identifiers and does not call isEnabled', async () => {
    mount(() => {
      useEnvironmentSetupRun(null, { organizationId: 'org-1' });
      useEnvironmentSetupRunBySession(null, { organizationId: 'org-1' });
      useEnvironmentSetupRunsForEnvironment(null, { organizationId: 'org-1' });
    });
    await flush();
    expect(rpcCalls).toEqual([]);
  });

  it('issues zero RPCs when disabled', async () => {
    const disabled = { organizationId: 'org-1', enabled: false };
    mount(() => {
      useEnvironmentSetupRun('run-1', disabled);
      useEnvironmentSetupRunBySession('session-1', disabled);
      useEnvironmentSetupRunsForEnvironment('environment-1', disabled);
      useOpenEnvironmentSetupRunStatuses(disabled);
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
});
