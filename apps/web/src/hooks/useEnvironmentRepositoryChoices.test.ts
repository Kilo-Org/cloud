/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- DOM must exist before loading React DOM. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { useTRPC } from '@/lib/trpc/utils';
import type * as EnvironmentRepositoryChoices from './useEnvironmentRepositoryChoices';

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

function queryOptionsFor(name: string, data: unknown) {
  return (input: unknown) => ({
    queryKey: [name, input],
    queryFn: async () => {
      rpcCalls.push(name);
      return data;
    },
  });
}

const githubRepositories = {
  repositories: [{ id: 1, name: 'repo', fullName: 'acme/repo', private: false }],
  integrationInstalled: true,
  syncedAt: null,
};
const gitlabRepositories = {
  repositories: [{ id: 2, name: 'tool', fullName: 'group/tool', private: false }],
  integrationInstalled: true,
  syncedAt: null,
};
const bitbucketRepositories = {
  status: 'available' as const,
  repositories: [{ id: 3, name: 'project', fullName: 'team/project', private: false }],
  syncedAt: null,
};

const mockTrpc = {
  organizations: {
    cloudAgentNext: {
      listGitHubRepositories: {
        queryOptions: queryOptionsFor('org.github', githubRepositories),
      },
      listGitLabRepositories: {
        queryOptions: queryOptionsFor('org.gitlab', gitlabRepositories),
      },
      listBitbucketRepositories: {
        queryOptions: queryOptionsFor('org.bitbucket', bitbucketRepositories),
      },
    },
  },
  cloudAgentNext: {
    listGitHubRepositories: {
      queryOptions: queryOptionsFor('personal.github', githubRepositories),
    },
    listGitLabRepositories: {
      queryOptions: queryOptionsFor('personal.gitlab', gitlabRepositories),
    },
  },
} as unknown as ReturnType<typeof useTRPC>;

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: () => mockTrpc }));

const { useEnvironmentRepositoryChoices, useEnvironmentRepositoryChoicesState } =
  require('./useEnvironmentRepositoryChoices') as typeof EnvironmentRepositoryChoices;

describe('useEnvironmentRepositoryChoices enabled gating', () => {
  let root: Root;
  let queryClient: QueryClient;

  function mount(render: () => void) {
    const container = dom.document.getElementById('root');
    if (!container) throw new Error('Missing environment repository choices test root');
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
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    act(() => root.unmount());
    queryClient.clear();
  });

  it('loads all providers by default for backward compatibility', async () => {
    let state: EnvironmentRepositoryChoices.EnvironmentRepositoryChoicesState | undefined;
    mount(() => {
      state = useEnvironmentRepositoryChoicesState('org-1');
    });
    await flush();

    expect(rpcCalls.sort()).toEqual(['org.bitbucket', 'org.github', 'org.gitlab']);
    expect(state?.choices.map(choice => choice.label)).toEqual([
      'acme/repo',
      'group/tool',
      'team/project',
    ]);
    expect(state?.isLoading).toBe(false);
  });

  it('issues zero provider queries and returns an empty state when disabled', async () => {
    let state: EnvironmentRepositoryChoices.EnvironmentRepositoryChoicesState | undefined;
    let choices: EnvironmentRepositoryChoices.EnvironmentRepositoryChoice[] | undefined;
    mount(() => {
      state = useEnvironmentRepositoryChoicesState('org-1', { enabled: false });
      choices = useEnvironmentRepositoryChoices(undefined, { enabled: false });
    });
    await flush();

    expect(rpcCalls).toEqual([]);
    expect(state).toEqual({ choices: [], isLoading: false, isError: false });
    expect(choices).toEqual([]);
  });
});
