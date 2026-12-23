/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so mocked modules are required after the mocks register. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { createRoot as createReactRoot } from 'react-dom/client';
import type { EnvironmentRepositoryChoicesState } from './useEnvironmentRepositoryChoices';

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

const requireFromHere = createRequire(__filename);
const { parseHTML } = requireFromHere('linkedom') as LinkedomModule;
const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
Object.assign(globalThis, {
  window: dom.window,
  document: dom.document,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

type QueryImpl = () => Promise<unknown>;
let githubQuery: QueryImpl = () => Promise.reject(new Error('github unavailable'));
let gitlabQuery: QueryImpl = () => Promise.reject(new Error('gitlab unavailable'));
let bitbucketQuery: QueryImpl = () => Promise.reject(new Error('bitbucket unavailable'));

const mockTrpc = {
  organizations: {
    cloudAgentNext: {
      listGitHubRepositories: {
        queryOptions: () => ({ queryKey: ['github', 'org'], queryFn: () => githubQuery() }),
      },
      listGitLabRepositories: {
        queryOptions: () => ({ queryKey: ['gitlab', 'org'], queryFn: () => gitlabQuery() }),
      },
      listBitbucketRepositories: {
        queryOptions: () => ({ queryKey: ['bitbucket', 'org'], queryFn: () => bitbucketQuery() }),
      },
    },
  },
  cloudAgentNext: {
    listGitHubRepositories: {
      queryOptions: () => ({ queryKey: ['github', 'personal'], queryFn: () => githubQuery() }),
    },
    listGitLabRepositories: {
      queryOptions: () => ({ queryKey: ['gitlab', 'personal'], queryFn: () => gitlabQuery() }),
    },
  },
};

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

const { useEnvironmentRepositoryChoices } = require('./useEnvironmentRepositoryChoices') as {
  useEnvironmentRepositoryChoices: (organizationId?: string) => EnvironmentRepositoryChoicesState;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderHook(organizationId: string | undefined) {
  let state: EnvironmentRepositoryChoicesState | undefined;
  function Probe() {
    state = useEnvironmentRepositoryChoices(organizationId);
    return null;
  }
  const container = dom.document.getElementById('root');
  if (!container) throw new Error('Missing test root');
  const { createRoot } = require('react-dom/client') as { createRoot: typeof createReactRoot };
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  async function settleUntil(predicate: () => boolean, what: string) {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (state && predicate()) return;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
      });
    }
    throw new Error(`Did not reach ${what}`);
  }
  return {
    queryClient,
    root,
    async render() {
      await act(async () => {
        root.render(
          createElement(QueryClientProvider, { client: queryClient }, createElement(Probe))
        );
      });
    },
    current() {
      if (!state) throw new Error('Hook has not rendered');
      return state;
    },
    settleUntil,
  };
}

describe('useEnvironmentRepositoryChoices', () => {
  let mounted: ReturnType<typeof renderHook> | undefined;

  beforeEach(() => {
    githubQuery = () => Promise.reject(new Error('github unavailable'));
    gitlabQuery = () => Promise.reject(new Error('gitlab unavailable'));
    bitbucketQuery = () => Promise.reject(new Error('bitbucket unavailable'));
  });

  afterEach(async () => {
    if (mounted) {
      await act(async () => {
        mounted?.root.unmount();
      });
      mounted.queryClient.clear();
    }
    mounted = undefined;
  });

  it('reports loading while retrying queries that failed with no data', async () => {
    mounted = renderHook('org-1');
    await mounted.render();
    await mounted.settleUntil(
      () => mounted!.current().isError && !mounted!.current().isLoading,
      'the initial error state'
    );

    expect(mounted.current().choices).toEqual([]);
    expect(mounted.current().isError).toBe(true);
    expect(mounted.current().isLoading).toBe(false);

    const retry = {
      github: deferred<unknown>(),
      gitlab: deferred<unknown>(),
      bitbucket: deferred<unknown>(),
    };
    githubQuery = () => retry.github.promise;
    gitlabQuery = () => retry.gitlab.promise;
    bitbucketQuery = () => retry.bitbucket.promise;

    await act(async () => {
      mounted!.current().refetch();
    });
    await mounted.settleUntil(() => mounted!.current().isLoading, 'the retry loading state');

    expect(mounted.current().isLoading).toBe(true);
    expect(mounted.current().choices).toEqual([]);

    await act(async () => {
      retry.github.resolve({ repositories: [{ fullName: 'Kilo-Org/cloud' }] });
      retry.gitlab.resolve({ repositories: [] });
      retry.bitbucket.resolve({ status: 'unavailable' });
    });
    await mounted.settleUntil(
      () => !mounted!.current().isLoading && !mounted!.current().isError,
      'the retry success state'
    );

    expect(mounted.current().isLoading).toBe(false);
    expect(mounted.current().isError).toBe(false);
    expect(mounted.current().choices).toEqual([
      {
        platform: 'github',
        label: 'Kilo-Org/cloud',
        repository: { platform: 'github', fullName: 'Kilo-Org/cloud' },
      },
    ]);
  });

  it('keeps existing choices visible during a background refetch', async () => {
    githubQuery = async () => ({ repositories: [{ fullName: 'Kilo-Org/cloud' }] });
    gitlabQuery = async () => ({ repositories: [] });
    bitbucketQuery = async () => ({ status: 'unavailable' });

    mounted = renderHook('org-1');
    await mounted.render();
    await mounted.settleUntil(
      () => mounted!.current().choices.length === 1 && !mounted!.current().isLoading,
      'the initial choices'
    );

    const pendingRefetch = deferred<unknown>();
    githubQuery = () => pendingRefetch.promise;

    await act(async () => {
      mounted!.current().refetch();
    });

    expect(mounted.current().isLoading).toBe(false);
    expect(mounted.current().choices).toHaveLength(1);

    await act(async () => {
      pendingRefetch.resolve({ repositories: [{ fullName: 'Kilo-Org/cloud' }] });
    });
    await mounted.settleUntil(
      () => !mounted!.current().isLoading,
      'the background refetch to settle'
    );
    expect(mounted.current().choices).toHaveLength(1);
  });
});
