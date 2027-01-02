import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  MutationObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryObserverOptions,
} from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import type {
  CombinedProfileMetadataResult,
  CombinedProfilesResult,
} from '@kilocode/cloud-agent-profile';
import {
  useCloudAgentModelSelectorList,
  useModelSelectorList,
} from '@/lib/hooks/use-openrouter-models';
import { TRPCProvider } from '@/lib/trpc/utils';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { useBuiltinAgentSettings, type CloudAgentSettingsData } from './useCloudAgentSettings';
import { useCloudAgentEnvironmentMutations } from './useCloudAgentEnvironments';
import {
  useBindRepoMutation,
  useCombinedProfileMetadata,
  useCombinedProfileMutations,
  useCombinedProfiles,
  useProfile,
  useProfileMetadata,
  useProfileMutations,
  useProfiles,
  useRepoBindings,
  useUnbindRepoMutation,
  type ProfileDetails,
  type ProfileMetadata,
  type ProfileOverview,
  type ProfileSelectorSummary,
  type ProfileSummary,
  type RepoBinding,
} from './useCloudAgentProfiles';

let queryClient: QueryClient;
let trpcClient: TRPCClient<RootRouter>;

beforeEach(() => {
  queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false, gcTime: Infinity } },
  });
  trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          observer.next({ result: { data: {} } });
          observer.complete();
        }),
    ],
  });
});

afterEach(() => {
  queryClient.clear();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function renderHook(useMetadata: () => unknown) {
  function Metadata() {
    useMetadata();
    return null;
  }

  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Metadata) })
    )
  );
}

type LinkedomModule = {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};

function installDom(): { container: HTMLElement; cleanup: () => void } {
  const linkedom = createRequire(__filename)('linkedom') as LinkedomModule;
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const installed = {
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
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  Object.assign(globalThis, installed);
  const container = document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}

function renderHookResult<T>(useHook: () => T): T {
  let result: T | undefined;
  function Hook() {
    result = useHook();
    return null;
  }

  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: createElement(Hook) })
    )
  );
  if (result === undefined) throw new Error('Hook did not return a result');
  return result;
}

function readCachedQueryData<T>(queryKey: readonly unknown[]): T {
  const data = queryClient.getQueryData<T>(queryKey);
  if (data === undefined) throw new Error('Expected cached query data');
  return data;
}

function readQueryOptions(useMetadata: () => unknown): QueryObserverOptions {
  renderHook(useMetadata);
  const query = queryClient.getQueryCache().getAll().at(-1);
  if (!query) throw new Error('Metadata query was not registered');
  return query.options as QueryObserverOptions;
}

describe.each([
  {
    name: 'personal models',
    useMetadata: () =>
      useModelSelectorList(undefined, true, 'member', {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }),
  },
  {
    name: 'organization models',
    useMetadata: () =>
      useModelSelectorList('org-1', true, 'member', {
        staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
        gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
      }),
  },
  { name: 'personal profiles', useMetadata: () => useProfiles() },
  { name: 'organization profiles', useMetadata: () => useProfiles({ organizationId: 'org-1' }) },
  { name: 'personal profile metadata', useMetadata: () => useProfileMetadata() },
  {
    name: 'organization profile metadata',
    useMetadata: () => useProfileMetadata({ organizationId: 'org-1' }),
  },
  { name: 'profile agents', useMetadata: () => useProfile('profile-1') },
  {
    name: 'combined profiles',
    useMetadata: () => useCombinedProfiles({ organizationId: 'org-1' }),
  },
  {
    name: 'combined profile metadata',
    useMetadata: () => useCombinedProfileMetadata({ organizationId: 'org-1' }),
  },
  { name: 'repository profile bindings', useMetadata: () => useRepoBindings() },
  { name: 'built-in modes', useMetadata: () => useBuiltinAgentSettings() },
])('$name cache', ({ useMetadata }) => {
  it('reuses metadata on remount for fifteen minutes, then refreshes', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const queryFn = jest.fn(async () => ({ orgProfiles: [], personalProfiles: [] }));
    const options = { ...readQueryOptions(useMetadata), queryFn };
    await queryClient.query(options);

    clock.mockReturnValue(now + 14 * 60_000);
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    expect(observer.getCurrentResult().data).toMatchObject({
      orgProfiles: [],
      personalProfiles: [],
    });
    expect(observer.getCurrentResult().isFetching).toBe(false);
    expect(queryFn).toHaveBeenCalledTimes(1);
    unsubscribe();

    clock.mockReturnValue(now + 15 * 60_000);
    await queryClient.query(options);
    expect(queryFn).toHaveBeenCalledTimes(2);
  });

  it('retains inactive metadata beyond five minutes until the fifteen-minute retention expires', async () => {
    jest.useFakeTimers();
    const queryFn = jest.fn(async () => ({ orgProfiles: [], personalProfiles: [] }));
    const options = { ...readQueryOptions(useMetadata), queryFn };
    await queryClient.query(options);

    await jest.advanceTimersByTimeAsync(14 * 60_000);
    expect(queryClient.getQueryData(options.queryKey)).toBeDefined();
    await queryClient.query(options);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(60_000);
    expect(queryClient.getQueryData(options.queryKey)).toBeUndefined();
  });

  it('allows invalidation and manual refresh before the TTL expires', async () => {
    const queryFn = jest.fn(async () => ({ orgProfiles: [], personalProfiles: [] }));
    const options = { ...readQueryOptions(useMetadata), queryFn };
    await queryClient.query(options);

    await queryClient.invalidateQueries({ queryKey: options.queryKey });
    await queryClient.query(options);
    expect(queryFn).toHaveBeenCalledTimes(2);

    const observer = new QueryObserver(queryClient, options);
    await observer.refetch();
    expect(queryFn).toHaveBeenCalledTimes(3);
    observer.destroy();
  });

  it('shows cached metadata while a stale entry refreshes in the background', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    const initial = { revision: 1, orgProfiles: [], personalProfiles: [] };
    let complete: ((value: typeof initial) => void) | undefined;
    const queryFn = jest
      .fn<() => Promise<typeof initial>>()
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            complete = resolve;
          })
      );
    const options = { ...readQueryOptions(useMetadata), queryFn };
    await queryClient.query(options);

    clock.mockReturnValue(now + 16 * 60_000);
    const observer = new QueryObserver(queryClient, options);
    const unsubscribe = observer.subscribe(() => {});
    expect(observer.getCurrentResult()).toMatchObject({
      data: { revision: 1 },
      isLoading: false,
      isFetching: true,
    });
    const refreshed = queryClient.query(options);
    if (!complete) throw new Error('Metadata refresh did not start');
    complete({ ...initial, revision: 2 });
    await refreshed;
    expect(observer.getCurrentResult().data).toMatchObject({ revision: 2 });
    unsubscribe();
  });
});

it('keeps personal, organization, model-audience, and profile caches separate', () => {
  const keys = [
    readQueryOptions(() => useModelSelectorList(undefined)).queryKey,
    readQueryOptions(() => useModelSelectorList('org-1')).queryKey,
    readQueryOptions(() => useModelSelectorList('org-2')).queryKey,
    readQueryOptions(() => useModelSelectorList('org-1', true, 'shared_services')).queryKey,
    readQueryOptions(() => useProfiles()).queryKey,
    readQueryOptions(() => useProfiles({ organizationId: 'org-1' })).queryKey,
    readQueryOptions(() => useProfiles({ organizationId: 'org-2' })).queryKey,
    readQueryOptions(() => useProfileMetadata()).queryKey,
    readQueryOptions(() => useProfileMetadata({ organizationId: 'org-1' })).queryKey,
    readQueryOptions(() => useProfileMetadata({ organizationId: 'org-2' })).queryKey,
    readQueryOptions(() => useCombinedProfileMetadata({ organizationId: 'org-1' })).queryKey,
    readQueryOptions(() => useProfile('profile-1')).queryKey,
    readQueryOptions(() => useProfile('profile-2')).queryKey,
    readQueryOptions(() => useProfile('profile-1', { organizationId: 'org-1' })).queryKey,
  ];

  expect(new Set(keys.map(key => JSON.stringify(key))).size).toBe(keys.length);
});

it('preserves the default model cache policy outside Cloud Agent', () => {
  const options = readQueryOptions(() => useModelSelectorList('org-1'));
  expect(options.staleTime).toBe(60_000);
});

it('shares one gateway catalog cache entry across sessions and selected models', () => {
  const selectionOptions = (model: string | undefined) =>
    readQueryOptions(() =>
      useCloudAgentModelSelectorList({
        organizationId: 'org-1',
        enabled: true,
        model,
        cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
      })
    );
  const first = selectionOptions('test/first');
  const otherModel = selectionOptions('test/other');
  const otherChat = selectionOptions('test/first');
  const noModel = selectionOptions(undefined);
  const selectorList = readQueryOptions(() =>
    useModelSelectorList('org-1', true, 'member', {
      staleTime: CLOUD_AGENT_METADATA_STALE_TIME,
      gcTime: CLOUD_AGENT_METADATA_STALE_TIME,
    })
  );
  const keys = [first, otherModel, otherChat, noModel, selectorList].map(options =>
    JSON.stringify(options.queryKey)
  );

  expect(new Set(keys).size).toBe(1);
  for (const options of [first, otherModel, otherChat, noModel]) {
    expect(options.staleTime).toBe(CLOUD_AGENT_METADATA_STALE_TIME);
    expect(options.gcTime).toBe(CLOUD_AGENT_METADATA_STALE_TIME);
  }
});

it('reuses a single shared gateway catalog fetch across session and model switches', async () => {
  const selectionOptions = (model: string) =>
    readQueryOptions(() =>
      useCloudAgentModelSelectorList({
        organizationId: 'org-1',
        enabled: true,
        model,
        cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
      })
    );
  const request = jest.fn(async () => ({ data: [{ id: 'test/first' }] }));
  const first = { ...selectionOptions('test/first'), queryFn: request };
  const otherModel = { ...selectionOptions('test/other'), queryFn: request };
  const otherChat = { ...selectionOptions('test/first'), queryFn: request };

  await queryClient.query(first);
  expect(request).toHaveBeenCalledTimes(1);

  const observer = new QueryObserver(queryClient, otherModel);
  const unsubscribe = observer.subscribe(() => {});
  expect(observer.getCurrentResult()).toMatchObject({
    isFetching: false,
    data: { data: [{ id: 'test/first' }] },
  });
  observer.setOptions(otherChat);
  expect(observer.getCurrentResult()).toMatchObject({
    isFetching: false,
    data: { data: [{ id: 'test/first' }] },
  });
  expect(request).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it('does not refetch the shared catalog when the selected model changes while disabled', async () => {
  const request = jest.fn(() => ({ data: [] }));
  const client = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          request();
          observer.next({ result: { data: { data: [] } } });
          observer.complete();
        }),
    ],
  });
  const optionsProxy = createTRPCOptionsProxy<RootRouter>({ client, queryClient });
  const queryKey = optionsProxy.models.selectorList.queryKey({
    organizationId: 'org-1',
    audience: 'member',
  });
  await expect(
    queryClient.fetchQuery({
      queryKey,
      queryFn: async () => {
        throw new Error('catalog unavailable');
      },
    })
  ).rejects.toThrow('catalog unavailable');
  expect(queryClient.getQueryState(queryKey)?.status).toBe('error');

  const dom = installDom();
  const root = createRoot(dom.container);
  function Harness({ model, enabled }: { model?: string; enabled: boolean }) {
    useCloudAgentModelSelectorList({
      organizationId: 'org-1',
      enabled,
      model,
      cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
    });
    return null;
  }
  const render = (model: string) =>
    act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TRPCProvider, {
            trpcClient: client,
            queryClient,
            children: createElement(Harness, { enabled: false, model }),
          })
        )
      );
    });
  try {
    await render('test/first');
    await render('test/second');
    expect(request).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    dom.cleanup();
  }
});

it('stores only the model-free catalog in the shared cache while forwarding selected model', async () => {
  const inputs: unknown[] = [];
  trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => opts => {
        inputs.push(opts.op.input);
        return observable(observer => {
          observer.next({
            result: {
              data: {
                data: [{ id: 'test/replacement' }],
                cloudAgentModelAvailable: false,
              },
            },
          });
          observer.complete();
        });
      },
    ],
  });
  const options = readQueryOptions(() =>
    useCloudAgentModelSelectorList({
      organizationId: 'org-1',
      enabled: true,
      model: 'kilo/test/saved',
      cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
    })
  );
  const cached = await queryClient.query(options);
  expect(inputs).toEqual([
    { organizationId: 'org-1', audience: 'member', cloudAgentSelectedModel: 'kilo/test/saved' },
  ]);
  expect(cached).toEqual({ data: [{ id: 'test/replacement' }] });
  expect(cached).not.toHaveProperty('cloudAgentModelAvailable');
});

it('derives cloud agent model availability from the shared catalog', () => {
  const catalog = { data: [{ id: 'test/replacement' }] };
  const options = readQueryOptions(() =>
    useCloudAgentModelSelectorList({
      organizationId: 'org-1',
      enabled: true,
      model: 'kilo/test/replacement',
      cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
    })
  );
  queryClient.setQueryData(options.queryKey, catalog);
  const availability = (model?: string) =>
    renderHookResult(() =>
      useCloudAgentModelSelectorList({
        organizationId: 'org-1',
        enabled: true,
        model,
        cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
      })
    ).cloudAgentModelAvailable;

  expect(availability('kilo/test/replacement')).toBe(true);
  expect(availability('test/replacement')).toBe(true);
  expect(availability('  kilo/test/replacement  ')).toBe(true);
  expect(availability('kilo/test/missing')).toBe(false);
  expect(availability(undefined)).toBeUndefined();
});

it.each(['personal', 'organization'] as const)(
  'invalidates every organization picker after a personal default changes in %s context',
  async context => {
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const combinedKeys = ['org-1', 'org-2'].map(organizationId =>
      trpc.agentProfiles.listCombined.queryKey({ organizationId })
    );
    const combinedMetadataKeys = ['org-1', 'org-2'].map(organizationId =>
      trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId })
    );
    for (const key of [...combinedKeys, ...combinedMetadataKeys]) {
      queryClient.setQueryData(key, {
        orgProfiles: [],
        personalProfiles: [],
        effectiveDefaultId: null,
      });
    }

    let changeDefault: (() => Promise<unknown>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      changeDefault = () => mutations.setAsDefault.mutateAsync({ profileId: 'profile-1' });
    });
    if (!changeDefault) throw new Error('Profile mutation was not registered');
    await changeDefault();

    for (const key of [...combinedKeys, ...combinedMetadataKeys]) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
  }
);

it('invalidates profile metadata caches when a repository binding is added', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const keys = [
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId: 'org-1' }),
  ];
  for (const key of keys) queryClient.setQueryData(key, []);

  let run: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutation = useBindRepoMutation('org-1');
    run = () =>
      mutation.mutateAsync({
        organizationId: 'org-1',
        profileId: 'profile-1',
        repoFullName: 'owner/repo',
        platform: 'github',
      });
  });
  if (!run) throw new Error('Bind mutation was not registered');
  await run();

  for (const key of keys) {
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  }
});

it('invalidates profile metadata caches when a repository binding is removed', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const keys = [
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId: 'org-1' }),
  ];
  for (const key of keys) queryClient.setQueryData(key, []);

  let run: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutation = useUnbindRepoMutation('org-1');
    run = () =>
      mutation.mutateAsync({
        organizationId: 'org-1',
        repoFullName: 'owner/repo',
        platform: 'github',
      });
  });
  if (!run) throw new Error('Unbind mutation was not registered');
  await run();

  for (const key of keys) {
    expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
  }
});

function captureInvalidations() {
  const keys: unknown[] = [];
  const resolvers: Array<() => void> = [];
  jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
    keys.push(filters.queryKey);
    return new Promise<void>(resolve => {
      resolvers.push(resolve);
    });
  });
  return { keys, resolvers };
}

async function flushPendingMicrotasks() {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
}

it('starts every environment cache invalidation concurrently and awaits all of them', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const expectedKeys = [
    trpc.cloudEnvironments.list.queryKey(),
    trpc.cloudEnvironments.listAll.queryKey(),
    trpc.cloudEnvironments.get.queryKey(),
    trpc.cloudEnvironments.buildStatus.queryKey(),
  ];
  const { keys, resolvers } = captureInvalidations();
  const mutations = renderHookResult(() => useCloudAgentEnvironmentMutations());
  let settled = false;
  const mutation = mutations.deleteEnvironment.mutateAsync({ environmentId: 'env-1' }).then(() => {
    settled = true;
  });

  await flushPendingMicrotasks();
  expect(keys).toHaveLength(expectedKeys.length);
  expect(keys).toEqual(expect.arrayContaining(expectedKeys));
  expect(settled).toBe(false);

  for (const resolve of resolvers) resolve();
  await mutation;
  expect(settled).toBe(true);
});

it('starts combined profile and settings cache invalidations concurrently and awaits all of them', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const expectedKeys = [
    trpc.agentProfiles.get.queryKey({ profileId: 'profile-1', organizationId: 'org-1' }),
    trpc.agentProfiles.overview.queryKey({ profileId: 'profile-1', organizationId: 'org-1' }),
    trpc.agentProfiles.listCombined.queryKey(),
    trpc.agentProfiles.listCombinedMetadata.queryKey(),
    trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined }),
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: undefined }),
    trpc.cloudAgentSettings.get.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: 'org-1' }),
    trpc.organizations.cloudAgentNext.getSandboxSelectionOptions.queryKey({
      organizationId: 'org-1',
    }),
  ];
  const { keys, resolvers } = captureInvalidations();
  const mutations = renderHookResult(() =>
    useCombinedProfileMutations({ organizationId: 'org-1' })
  );
  let settled = false;
  const mutation = mutations.deleteProfile
    .mutateAsync({ profileId: 'profile-1', organizationId: 'org-1' })
    .then(() => {
      settled = true;
    });

  await flushPendingMicrotasks();
  expect(keys).toHaveLength(expectedKeys.length);
  expect(keys).toEqual(expect.arrayContaining(expectedKeys));
  expect(settled).toBe(false);

  for (const resolve of resolvers) resolve();
  await mutation;
  expect(settled).toBe(true);
});

it.each(['personal', 'organization'] as const)(
  'invalidates the profile vars cache once after a bulk variable save in %s context',
  async context => {
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const varsKey = trpc.agentProfiles.vars.queryKey(
      context === 'personal'
        ? { profileId: 'profile-1' }
        : { profileId: 'profile-1', organizationId: 'org-1' }
    );
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });

    let save: (() => Promise<unknown>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      save = () =>
        mutations.setVars.mutateAsync({
          profileId: 'profile-1',
          ...(context === 'organization' ? { organizationId: 'org-1' } : {}),
          vars: [{ key: 'FIRST', value: 'one', isSecret: false }],
        });
    });
    if (!save) throw new Error('Bulk variable mutation was not registered');
    await save();

    expect(keys.filter(key => JSON.stringify(key) === JSON.stringify(varsKey))).toHaveLength(1);
  }
);

type SaveNetworkSecretsResult = {
  failures: Array<{ key: string; message: string }>;
  saved: boolean;
};

function createProfileMutationClient(
  options: {
    failDeleteKeys?: readonly string[];
    failSetVars?: string;
    holdDeletes?: boolean;
  } = {}
) {
  const calls: Array<{
    path: string;
    input: Record<string, unknown>;
    context: Record<string, unknown> | undefined;
  }> = [];
  const pendingDeletes: Array<() => void> = [];
  const client = createTRPCClient<RootRouter>({
    links: [
      () => opts =>
        observable(observer => {
          const path = opts.op.path;
          const input = opts.op.input as Record<string, unknown>;
          calls.push({
            path,
            input,
            context: opts.op.context as Record<string, unknown> | undefined,
          });
          const key = typeof input.key === 'string' ? input.key : undefined;
          if (
            path === 'agentProfiles.deleteVar' &&
            key !== undefined &&
            options.failDeleteKeys?.includes(key)
          ) {
            observer.error(new TRPCClientError<RootRouter>(`Could not delete ${key}`));
            return;
          }
          if (path === 'agentProfiles.setVars' && options.failSetVars) {
            observer.error(new TRPCClientError<RootRouter>(options.failSetVars));
            return;
          }
          const complete = () => {
            observer.next({ result: { data: { success: true } } });
            observer.complete();
          };
          if (path === 'agentProfiles.deleteVar' && options.holdDeletes) {
            pendingDeletes.push(complete);
            return;
          }
          complete();
        }),
    ],
  });
  return { client, calls, pendingDeletes };
}

function expectedProfileInvalidationKeys(
  context: 'personal' | 'organization',
  profileId: string,
  collection: 'vars' | 'skills' = 'vars'
): unknown[] {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const collectionKey = (organizationId: string | undefined) =>
    collection === 'skills'
      ? trpc.agentProfiles.skills.queryKey({ profileId, organizationId })
      : trpc.agentProfiles.vars.queryKey({ profileId, organizationId });
  if (context === 'personal') {
    return [
      trpc.agentProfiles.get.queryKey({ profileId, organizationId: undefined }),
      trpc.agentProfiles.overview.queryKey({ profileId, organizationId: undefined }),
      collectionKey(undefined),
      trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
      trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined }),
      trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: undefined }),
      trpc.agentProfiles.listCombined.queryKey(),
      trpc.agentProfiles.listCombinedMetadata.queryKey(),
    ];
  }
  return [
    trpc.agentProfiles.get.queryKey({ profileId, organizationId: 'org-1' }),
    trpc.agentProfiles.overview.queryKey({ profileId, organizationId: 'org-1' }),
    collectionKey('org-1'),
    trpc.agentProfiles.listCombined.queryKey(),
    trpc.agentProfiles.listCombinedMetadata.queryKey(),
    trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined }),
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: undefined }),
  ];
}

function expectedOrganizationProfileMutationSkillKeys(
  organizationId: string,
  profileId: string
): unknown[] {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  return [
    trpc.agentProfiles.get.queryKey({ profileId, organizationId }),
    trpc.agentProfiles.overview.queryKey({ profileId, organizationId }),
    trpc.agentProfiles.skills.queryKey({ profileId, organizationId }),
    trpc.agentProfiles.list.queryKey({ organizationId }),
    trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
    trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
    trpc.agentProfiles.listCombined.queryKey(),
    trpc.agentProfiles.listCombinedMetadata.queryKey(),
  ];
}

it.each(['personal', 'organization'] as const)(
  'batches network secret upserts after deletes and invalidates once in %s context',
  async context => {
    const { client, calls, pendingDeletes } = createProfileMutationClient({ holdDeletes: true });
    trpcClient = client;
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });
    const changes = [
      { key: 'DELETE_A', delete: true as const },
      {
        key: 'NEW_A',
        value: 'synthetic-a',
        allowedHosts: ['a.example.com'],
        locations: ['header'] as ['header'],
      },
      { key: 'DELETE_B', delete: true as const },
      {
        key: 'NEW_B',
        value: 'synthetic-b',
        allowedHosts: ['b.example.com'],
        locations: ['header'] as ['header'],
      },
    ];
    let save: (() => Promise<unknown>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      save = () =>
        mutations.saveNetworkSecrets.mutateAsync({
          profileId: 'profile-1',
          ...(context === 'organization' ? { organizationId: 'org-1' } : {}),
          changes,
        });
    });
    if (!save) throw new Error('Network secret mutation was not registered');

    const pending = save();
    await flushPendingMicrotasks();
    expect(calls.map(call => call.path)).toEqual([
      'agentProfiles.deleteVar',
      'agentProfiles.deleteVar',
    ]);
    expect(pendingDeletes).toHaveLength(2);
    expect(keys).toHaveLength(0);

    for (const release of pendingDeletes) release();
    await expect(pending).resolves.toEqual({ failures: [], saved: true });

    expect(calls.map(call => call.path)).toEqual([
      'agentProfiles.deleteVar',
      'agentProfiles.deleteVar',
      'agentProfiles.setVars',
    ]);
    expect(calls.filter(call => call.path === 'agentProfiles.setVar')).toHaveLength(0);
    const owner = context === 'organization' ? { organizationId: 'org-1' } : {};
    expect(calls[0]?.input).toEqual({ profileId: 'profile-1', ...owner, key: 'DELETE_A' });
    expect(calls[1]?.input).toEqual({ profileId: 'profile-1', ...owner, key: 'DELETE_B' });
    expect(calls[2]?.input).toEqual({
      profileId: 'profile-1',
      ...owner,
      vars: [
        {
          key: 'NEW_A',
          value: 'synthetic-a',
          isSecret: true,
          networkSecret: { allowedHosts: ['a.example.com'], locations: ['header'] },
        },
        {
          key: 'NEW_B',
          value: 'synthetic-b',
          isSecret: true,
          networkSecret: { allowedHosts: ['b.example.com'], locations: ['header'] },
        },
      ],
    });
    expect(keys).toEqual(expectedProfileInvalidationKeys(context, 'profile-1'));
  }
);

it.each(['personal', 'organization'] as const)(
  'invalidates once when upserts succeed after a delete failure in %s context',
  async context => {
    const { client, calls } = createProfileMutationClient({ failDeleteKeys: ['DELETE_A'] });
    trpcClient = client;
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });
    const changes = [
      {
        key: 'NEW_FIRST',
        value: 'synthetic-first',
        allowedHosts: ['first.example.com'],
        locations: ['header'] as ['header'],
      },
      { key: 'DELETE_A', delete: true as const },
      {
        key: 'NEW_SECOND',
        value: 'synthetic-second',
        allowedHosts: ['second.example.com'],
        locations: ['header'] as ['header'],
      },
    ];
    let save: (() => Promise<SaveNetworkSecretsResult>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      save = () =>
        mutations.saveNetworkSecrets.mutateAsync({
          profileId: 'profile-1',
          ...(context === 'organization' ? { organizationId: 'org-1' } : {}),
          changes,
        });
    });
    if (!save) throw new Error('Network secret mutation was not registered');

    await expect(save()).resolves.toEqual({
      failures: [{ key: 'DELETE_A', message: 'Could not delete DELETE_A' }],
      saved: true,
    });
    expect(calls.map(call => call.path)).toEqual([
      'agentProfiles.deleteVar',
      'agentProfiles.setVars',
    ]);
    expect(keys).toEqual(expectedProfileInvalidationKeys(context, 'profile-1'));
  }
);

it.each(['personal', 'organization'] as const)(
  'invalidates once with saved true when a delete succeeds and upserts fail in %s context',
  async context => {
    const { client, calls } = createProfileMutationClient({
      failDeleteKeys: ['DELETE_B'],
      failSetVars: 'Profiles are limited to 50 variables',
    });
    trpcClient = client;
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });
    const changes = [
      {
        key: 'NEW_A',
        value: 'synthetic-a',
        allowedHosts: ['a.example.com'],
        locations: ['header'] as ['header'],
      },
      { key: 'DELETE_B', delete: true as const },
      { key: 'DELETE_A', delete: true as const },
      {
        key: 'NEW_C',
        value: 'synthetic-c',
        allowedHosts: ['c.example.com'],
        locations: ['header'] as ['header'],
      },
    ];
    let save: (() => Promise<SaveNetworkSecretsResult>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      save = () =>
        mutations.saveNetworkSecrets.mutateAsync({
          profileId: 'profile-1',
          ...(context === 'organization' ? { organizationId: 'org-1' } : {}),
          changes,
        });
    });
    if (!save) throw new Error('Network secret mutation was not registered');

    await expect(save()).resolves.toEqual({
      failures: [
        { key: 'NEW_A', message: 'Profiles are limited to 50 variables' },
        { key: 'DELETE_B', message: 'Could not delete DELETE_B' },
        { key: 'NEW_C', message: 'Profiles are limited to 50 variables' },
      ],
      saved: true,
    });
    expect(calls.map(call => call.path)).toEqual([
      'agentProfiles.deleteVar',
      'agentProfiles.deleteVar',
      'agentProfiles.setVars',
    ]);
    expect(keys).toEqual(expectedProfileInvalidationKeys(context, 'profile-1'));
  }
);

it.each(['personal', 'organization'] as const)(
  'defers custom skill invalidation during a skill import batch and invalidates once afterward in %s context',
  async context => {
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });
    const organizationId = context === 'organization' ? 'org-1' : undefined;
    let mutations: ReturnType<typeof useProfileMutations> | undefined;
    renderHook(() => {
      mutations = useProfileMutations(organizationId ? { organizationId } : {});
    });
    if (!mutations) throw new Error('Profile mutations were not registered');

    const variables = {
      profileId: 'profile-1',
      ...(organizationId ? { organizationId } : {}),
      name: 'skill-a',
      rawMarkdown: '# skill-a',
    };
    const endInnerBatch = mutations.beginSkillImportBatch();
    const endOuterBatch = mutations.beginSkillImportBatch();
    await mutations.createCustomSkill.mutateAsync(variables);
    expect(keys).toHaveLength(0);

    endInnerBatch();
    endInnerBatch();
    await mutations.createCustomSkill.mutateAsync({ ...variables, name: 'skill-b' });
    expect(keys).toHaveLength(0);

    endOuterBatch();
    await mutations.invalidateProfile('profile-1', ['skills']);
    const expected =
      context === 'organization' && organizationId
        ? expectedOrganizationProfileMutationSkillKeys(organizationId, 'profile-1')
        : expectedProfileInvalidationKeys('personal', 'profile-1', 'skills');
    expect(keys).toEqual(expected);

    keys.length = 0;
    await mutations.createCustomSkill.mutateAsync({ ...variables, name: 'skill-c' });
    expect(keys).toEqual(expected);
  }
);

it.each(['personal', 'organization'] as const)(
  'sends custom skill creation outside HTTP batching in %s context',
  async context => {
    const { client, calls } = createProfileMutationClient();
    trpcClient = client;
    const organizationId = context === 'organization' ? 'org-1' : undefined;
    let mutations: ReturnType<typeof useProfileMutations> | undefined;
    renderHook(() => {
      mutations = useProfileMutations(organizationId ? { organizationId } : {});
    });
    if (!mutations) throw new Error('Profile mutations were not registered');

    await mutations.createCustomSkill.mutateAsync({
      profileId: 'profile-1',
      ...(organizationId ? { organizationId } : {}),
      name: 'skill-a',
      rawMarkdown: '# skill-a',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.context).toEqual({ skipBatch: true });
  }
);

it('defers custom skill invalidation during a skill import batch and invalidates once afterward for combined organization profiles', async () => {
  const keys: unknown[] = [];
  jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
    keys.push(filters.queryKey);
    return Promise.resolve();
  });
  let mutations: ReturnType<typeof useCombinedProfileMutations> | undefined;
  renderHook(() => {
    mutations = useCombinedProfileMutations({ organizationId: 'org-1' });
  });
  if (!mutations) throw new Error('Profile mutations were not registered');

  const variables = {
    profileId: 'profile-1',
    organizationId: 'org-1',
    name: 'skill-a',
    rawMarkdown: '# skill-a',
  };
  const endBatch = mutations.beginSkillImportBatch();
  await mutations.createCustomSkill.mutateAsync(variables);
  await mutations.createCustomSkill.mutateAsync({ ...variables, name: 'skill-b' });
  expect(keys).toHaveLength(0);

  endBatch();
  await mutations.invalidateProfile('profile-1', 'org-1', ['skills']);
  const expected = expectedProfileInvalidationKeys('organization', 'profile-1', 'skills');
  expect(keys).toEqual(expected);

  keys.length = 0;
  await mutations.createCustomSkill.mutateAsync({ ...variables, name: 'skill-c' });
  expect(keys).toEqual(expected);
});

it.each(['personal', 'organization'] as const)(
  'returns failures in input order without invalidation when every operation fails in %s context',
  async context => {
    const { client, calls } = createProfileMutationClient({
      failDeleteKeys: ['DELETE_B', 'DELETE_D'],
      failSetVars: 'Profiles are limited to 50 variables',
    });
    trpcClient = client;
    const keys: unknown[] = [];
    jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
      keys.push(filters.queryKey);
      return Promise.resolve();
    });
    const changes = [
      {
        key: 'NEW_A',
        value: 'synthetic-a',
        allowedHosts: ['a.example.com'],
        locations: ['header'] as ['header'],
      },
      { key: 'DELETE_B', delete: true as const },
      {
        key: 'NEW_C',
        value: 'synthetic-c',
        allowedHosts: ['c.example.com'],
        locations: ['header'] as ['header'],
      },
      { key: 'DELETE_D', delete: true as const },
    ];
    let save: (() => Promise<SaveNetworkSecretsResult>) | undefined;
    renderHook(() => {
      const mutations =
        context === 'personal'
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: 'org-1' });
      save = () =>
        mutations.saveNetworkSecrets.mutateAsync({
          profileId: 'profile-1',
          ...(context === 'organization' ? { organizationId: 'org-1' } : {}),
          changes,
        });
    });
    if (!save) throw new Error('Network secret mutation was not registered');

    await expect(save()).resolves.toEqual({
      failures: [
        { key: 'NEW_A', message: 'Profiles are limited to 50 variables' },
        { key: 'DELETE_B', message: 'Could not delete DELETE_B' },
        { key: 'NEW_C', message: 'Profiles are limited to 50 variables' },
        { key: 'DELETE_D', message: 'Could not delete DELETE_D' },
      ],
      saved: false,
    });
    expect(calls.map(call => call.path)).toEqual([
      'agentProfiles.deleteVar',
      'agentProfiles.deleteVar',
      'agentProfiles.setVars',
    ]);
    expect(keys).toHaveLength(0);
  }
);

it('does not issue network secret RPCs or invalidations when there are no changes', async () => {
  const { client, calls } = createProfileMutationClient();
  trpcClient = client;
  const invalidate = jest
    .spyOn(queryClient, 'invalidateQueries')
    .mockImplementation(() => Promise.resolve());
  let save: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutations = useProfileMutations();
    save = () => mutations.saveNetworkSecrets.mutateAsync({ profileId: 'profile-1', changes: [] });
  });
  if (!save) throw new Error('Network secret mutation was not registered');

  await expect(save()).resolves.toEqual({ failures: [], saved: false });
  expect(calls).toHaveLength(0);
  expect(invalidate).not.toHaveBeenCalled();
});

it('creates profile mutation observers lazily only for accessed keys', () => {
  const setOptions = jest.spyOn(MutationObserver.prototype, 'setOptions');
  const subscribe = jest.spyOn(MutationObserver.prototype, 'subscribe');
  const mutations = renderHookResult(() => useProfileMutations());

  expect(setOptions).not.toHaveBeenCalled();
  expect(subscribe).not.toHaveBeenCalled();

  const deleteMcp = mutations.deleteMcp;
  const firstObservers = new Set(setOptions.mock.contexts);
  expect(firstObservers.size).toBe(1);
  expect(mutations.deleteMcp).toBe(deleteMcp);

  expect(mutations.deleteSkill.isIdle).toBe(true);
  expect(new Set(setOptions.mock.contexts).size).toBe(2);
  expect(mutations.deleteMcp).toBe(deleteMcp);
  expect(subscribe).not.toHaveBeenCalled();
});

it('updates accessed profile mutation state and releases observer subscriptions on unmount', async () => {
  let finish: (() => void) | undefined;
  trpcClient = createTRPCClient<RootRouter>({
    links: [
      () => () =>
        observable(observer => {
          finish = () => {
            observer.next({ result: { data: { id: '00000000-0000-4000-8000-000000000001' } } });
            observer.complete();
          };
        }),
    ],
  });
  const setOptions = jest.spyOn(MutationObserver.prototype, 'setOptions');
  const subscribe = jest.spyOn(MutationObserver.prototype, 'subscribe');
  const dom = installDom();
  const root = createRoot(dom.container);
  let mutations: ReturnType<typeof useProfileMutations> | undefined;

  function Harness() {
    const bundle = useProfileMutations();
    mutations = bundle;
    const mutation = bundle.createSkillsShSkill;
    return createElement('span', null, mutation.isPending ? 'pending' : 'idle');
  }

  try {
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(TRPCProvider, {
            trpcClient,
            queryClient,
            children: createElement(Harness),
          })
        )
      );
    });

    expect(dom.container.textContent).toBe('idle');
    const observers = [...new Set(setOptions.mock.contexts)] as MutationObserver<
      unknown,
      Error,
      unknown,
      unknown
    >[];
    expect(observers).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(observers.every(observer => observer.hasListeners())).toBe(true);

    await act(async () => {
      mutations?.createSkillsShSkill.mutate({
        profileId: 'profile-1',
        source: 'owner/repo@skill',
      });
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });

    expect(dom.container.textContent).toBe('pending');
    expect(mutations?.createSkillsShSkill.isPending).toBe(true);

    await act(async () => {
      finish?.();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    });

    expect(dom.container.textContent).toBe('idle');
    expect(mutations?.createSkillsShSkill.isSuccess).toBe(true);

    await act(async () => {
      root.unmount();
    });
    expect(observers.every(observer => !observer.hasListeners())).toBe(true);
  } finally {
    dom.cleanup();
  }
});

const updateProfileId = '00000000-0000-4000-8000-000000000001';
const otherProfileId = '00000000-0000-4000-8000-000000000002';
const updateOrgId = '00000000-0000-4000-8000-000000000003';
const otherOrgId = '00000000-0000-4000-8000-000000000004';

function metadataProfile(id: string, name: string, description: string | null): ProfileMetadata {
  return {
    id,
    name,
    description,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function summaryProfile(id: string, name: string, description: string | null): ProfileSummary {
  return {
    ...metadataProfile(id, name, description),
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
    instructionCount: 0,
  };
}

function overviewProfile(id: string, name: string, description: string | null): ProfileOverview {
  return { ...summaryProfile(id, name, description), lastUsedAt: null };
}

function detailsProfile(id: string, name: string, description: string | null): ProfileDetails {
  return {
    ...metadataProfile(id, name, description),
    lastUsedAt: null,
    vars: [],
    commands: [],
    mcpServers: [],
    skills: [],
    agents: [],
    kiloCommands: [],
    instructions: [],
  };
}

function settingsWithRepositories(
  repositories: CloudAgentSettingsData['repositories']
): CloudAgentSettingsData {
  return {
    canManage: true,
    contextAllocation: null,
    builtinAgents: {},
    modelContextLimits: {},
    autoGit: { autoCommit: true, autoBranch: true },
    repositories,
    capabilities: null,
    capabilitiesByPlatform: { github: null, gitlab: null },
  };
}

function seedProfileUpdateCaches(organizationId: string | undefined) {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const ownerKey: 'orgProfiles' | 'personalProfiles' =
    organizationId !== undefined ? 'orgProfiles' : 'personalProfiles';
  const otherOwnerKey: 'orgProfiles' | 'personalProfiles' =
    organizationId !== undefined ? 'personalProfiles' : 'orgProfiles';
  const ownerType: 'organization' | 'user' = organizationId !== undefined ? 'organization' : 'user';

  const matchingDetails = detailsProfile(updateProfileId, 'Original', 'Old description');
  const matchingOverview = overviewProfile(updateProfileId, 'Original', 'Old description');
  const matchingSummary = summaryProfile(updateProfileId, 'Original', 'Old description');
  const matchingMetadata = metadataProfile(updateProfileId, 'Original', 'Old description');
  const matchingSelectorSummary = {
    ...matchingMetadata,
    varCount: 2,
    commandCount: 1,
  };
  const otherSummary = summaryProfile(otherProfileId, 'Other', 'Other description');
  const otherMetadata = metadataProfile(otherProfileId, 'Other', 'Other description');
  const otherSelectorSummary = {
    ...otherMetadata,
    varCount: 1,
    commandCount: 0,
  };

  const listData = [matchingSummary, otherSummary];
  const metadataListData = [matchingMetadata, otherMetadata];
  const selectorSummariesData: ProfileSelectorSummary[] = [
    matchingSelectorSummary,
    otherSelectorSummary,
  ];
  const ownedListProfiles = [
    { ...matchingSummary, ownerType },
    { ...otherSummary, ownerType },
  ];
  const ownedMetadataProfiles = [
    { ...matchingMetadata, ownerType },
    { ...otherMetadata, ownerType },
  ];
  const combinedListData: CombinedProfilesResult = {
    orgProfiles: organizationId !== undefined ? ownedListProfiles : [],
    personalProfiles: organizationId === undefined ? ownedListProfiles : [],
    effectiveDefaultId: null,
  };
  const combinedMetadataData: CombinedProfileMetadataResult = {
    orgProfiles: organizationId !== undefined ? ownedMetadataProfiles : [],
    personalProfiles: organizationId === undefined ? ownedMetadataProfiles : [],
    effectiveDefaultId: null,
  };

  const matchingSettingsRow: CloudAgentSettingsData['repositories'][number] = {
    repositoryFullName: 'acme/repo',
    repositoryPlatform: 'github',
    profileId: updateProfileId,
    profileName: 'Original',
    allocation: null,
  };
  const otherSettingsRow: CloudAgentSettingsData['repositories'][number] = {
    repositoryFullName: 'acme/other',
    repositoryPlatform: 'github',
    profileId: otherProfileId,
    profileName: 'Other',
    allocation: null,
  };
  const settingsData = settingsWithRepositories([matchingSettingsRow, otherSettingsRow]);
  const bindingsData: RepoBinding[] = [
    {
      repoFullName: 'acme/repo',
      platform: 'github',
      profileId: updateProfileId,
      profileName: 'Original',
    },
    {
      repoFullName: 'acme/other',
      platform: 'github',
      profileId: otherProfileId,
      profileName: 'Other',
    },
  ];

  const keys = {
    get: trpc.agentProfiles.get.queryKey({ profileId: updateProfileId, organizationId }),
    overview: trpc.agentProfiles.overview.queryKey({ profileId: updateProfileId, organizationId }),
    list: trpc.agentProfiles.list.queryKey({ organizationId }),
    listMetadata: trpc.agentProfiles.listMetadata.queryKey({ organizationId }),
    listSelectorSummaries: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId }),
    listCombined: trpc.agentProfiles.listCombined.queryKey({ organizationId: updateOrgId }),
    listCombinedMetadata: trpc.agentProfiles.listCombinedMetadata.queryKey({
      organizationId: updateOrgId,
    }),
    settings: trpc.cloudAgentSettings.get.queryKey({ organizationId }),
    bindings: trpc.agentProfiles.listRepoBindings.queryKey({ organizationId }),
  };

  queryClient.setQueryData(keys.get, matchingDetails);
  queryClient.setQueryData(keys.overview, matchingOverview);
  queryClient.setQueryData(keys.list, listData);
  queryClient.setQueryData(keys.listMetadata, metadataListData);
  queryClient.setQueryData(keys.listSelectorSummaries, selectorSummariesData);
  queryClient.setQueryData(keys.listCombined, combinedListData);
  queryClient.setQueryData(keys.listCombinedMetadata, combinedMetadataData);
  queryClient.setQueryData(keys.settings, settingsData);
  queryClient.setQueryData(keys.bindings, bindingsData);

  return {
    keys,
    ownerKey,
    otherOwnerKey,
    matchingDetails,
    listData,
    metadataListData,
    selectorSummariesData,
    combinedListData,
    combinedMetadataData,
    settingsData,
    bindingsData,
  };
}

it.each([
  { name: 'personal', organizationId: undefined },
  { name: 'organization', organizationId: updateOrgId },
] as const)(
  'patches profile metadata and reference names on $name update without invalidating',
  async ({ organizationId }) => {
    const seeded = seedProfileUpdateCaches(organizationId);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

    let update: (() => Promise<unknown>) | undefined;
    renderHook(() => {
      const mutations =
        organizationId === undefined
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: updateOrgId });
      update = () =>
        mutations.updateProfile.mutateAsync({
          profileId: updateProfileId,
          organizationId,
          name: 'Renamed',
          description: 'New description',
        });
    });
    if (!update) throw new Error('Profile update mutation was not registered');
    const beforeUpdate = Date.now();
    await update();
    const afterUpdate = Date.now();

    expect(invalidate).not.toHaveBeenCalled();

    const updatedDetails = readCachedQueryData<ProfileDetails>(seeded.keys.get);
    expect(updatedDetails).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
    });
    expect(updatedDetails).not.toBe(seeded.matchingDetails);
    expect(updatedDetails.vars).toBe(seeded.matchingDetails.vars);
    expect(updatedDetails.updatedAt).not.toBe(seeded.matchingDetails.updatedAt);
    const updatedAt = Date.parse(updatedDetails.updatedAt);
    expect(updatedAt).toBeGreaterThanOrEqual(beforeUpdate);
    expect(updatedAt).toBeLessThanOrEqual(afterUpdate);

    const updatedOverview = readCachedQueryData<ProfileOverview>(seeded.keys.overview);
    expect(updatedOverview).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
    });

    const updatedList = readCachedQueryData<ProfileSummary[]>(seeded.keys.list);
    expect(updatedList?.map(profile => profile.name)).toEqual(['Other', 'Renamed']);
    expect(updatedList?.[0]).toEqual(seeded.listData[1]);
    expect(updatedList?.[1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
    });

    const updatedMetadata = readCachedQueryData<ProfileMetadata[]>(seeded.keys.listMetadata);
    expect(updatedMetadata?.map(profile => profile.name)).toEqual(['Other', 'Renamed']);
    expect(updatedMetadata?.[0]).toEqual(seeded.metadataListData[1]);
    expect(updatedMetadata?.[1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
    });

    const updatedSelectorSummaries = readCachedQueryData<ProfileSelectorSummary[]>(
      seeded.keys.listSelectorSummaries
    );
    expect(updatedSelectorSummaries?.map(profile => profile.name)).toEqual(['Other', 'Renamed']);
    expect(updatedSelectorSummaries?.[0]).toEqual(seeded.selectorSummariesData[1]);
    expect(updatedSelectorSummaries?.[1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
      varCount: 2,
      commandCount: 1,
    });

    const updatedCombined = readCachedQueryData<CombinedProfilesResult>(seeded.keys.listCombined);
    expect(updatedCombined[seeded.ownerKey].map(profile => profile.name)).toEqual([
      'Other',
      'Renamed',
    ]);
    expect(updatedCombined[seeded.ownerKey][0]).toEqual(
      seeded.combinedListData[seeded.ownerKey][1]
    );
    expect(updatedCombined[seeded.ownerKey][1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
    });
    expect(updatedCombined[seeded.otherOwnerKey]).toBe(
      seeded.combinedListData[seeded.otherOwnerKey]
    );

    const updatedCombinedMetadata = readCachedQueryData<CombinedProfileMetadataResult>(
      seeded.keys.listCombinedMetadata
    );
    expect(updatedCombinedMetadata[seeded.ownerKey].map(profile => profile.name)).toEqual([
      'Other',
      'Renamed',
    ]);
    expect(updatedCombinedMetadata[seeded.ownerKey][0]).toEqual(
      seeded.combinedMetadataData[seeded.ownerKey][1]
    );
    expect(updatedCombinedMetadata[seeded.ownerKey][1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed',
      description: 'New description',
      updatedAt: updatedDetails.updatedAt,
    });
    expect(updatedCombinedMetadata[seeded.otherOwnerKey]).toBe(
      seeded.combinedMetadataData[seeded.otherOwnerKey]
    );

    const updatedSettings = readCachedQueryData<CloudAgentSettingsData>(seeded.keys.settings);
    expect(updatedSettings).not.toBe(seeded.settingsData);
    expect(updatedSettings.repositories[0]).toMatchObject({
      profileId: updateProfileId,
      profileName: 'Renamed',
    });
    expect(updatedSettings.repositories[1]).toBe(seeded.settingsData.repositories[1]);

    const updatedBindings = readCachedQueryData<RepoBinding[]>(seeded.keys.bindings);
    expect(updatedBindings).not.toBe(seeded.bindingsData);
    expect(updatedBindings?.[0]).toMatchObject({
      profileId: updateProfileId,
      profileName: 'Renamed',
    });
    expect(updatedBindings?.[1]).toBe(seeded.bindingsData[1]);
  }
);

it.each([
  { name: 'personal', organizationId: undefined },
  { name: 'organization', organizationId: updateOrgId },
] as const)(
  'leaves settings and repository bindings untouched on $name description-only update',
  async ({ organizationId }) => {
    const seeded = seedProfileUpdateCaches(organizationId);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

    let update: (() => Promise<unknown>) | undefined;
    renderHook(() => {
      const mutations =
        organizationId === undefined
          ? useProfileMutations()
          : useCombinedProfileMutations({ organizationId: updateOrgId });
      update = () =>
        mutations.updateProfile.mutateAsync({
          profileId: updateProfileId,
          organizationId,
          description: 'Description only',
        });
    });
    if (!update) throw new Error('Profile update mutation was not registered');
    const beforeUpdate = Date.now();
    await update();
    const afterUpdate = Date.now();

    expect(invalidate).not.toHaveBeenCalled();
    const updatedDetails = readCachedQueryData<ProfileDetails>(seeded.keys.get);
    expect(updatedDetails).toMatchObject({
      id: updateProfileId,
      name: 'Original',
      description: 'Description only',
    });
    expect(updatedDetails.updatedAt).not.toBe(seeded.matchingDetails.updatedAt);
    const updatedAt = Date.parse(updatedDetails.updatedAt);
    expect(updatedAt).toBeGreaterThanOrEqual(beforeUpdate);
    expect(updatedAt).toBeLessThanOrEqual(afterUpdate);
    expect(readCachedQueryData<ProfileOverview>(seeded.keys.overview)).toMatchObject({
      updatedAt: updatedDetails.updatedAt,
    });
    const updatedList = readCachedQueryData<ProfileSummary[]>(seeded.keys.list);
    expect(updatedList?.map(profile => profile.name)).toEqual(['Original', 'Other']);
    expect(updatedList?.[0]).toMatchObject({
      name: 'Original',
      description: 'Description only',
      updatedAt: updatedDetails.updatedAt,
    });
    const updatedMetadata = readCachedQueryData<ProfileMetadata[]>(seeded.keys.listMetadata);
    expect(updatedMetadata.map(profile => profile.name)).toEqual(['Original', 'Other']);
    expect(updatedMetadata?.[0]).toMatchObject({
      name: 'Original',
      description: 'Description only',
      updatedAt: updatedDetails.updatedAt,
    });
    const updatedSelectorSummaries = readCachedQueryData<ProfileSelectorSummary[]>(
      seeded.keys.listSelectorSummaries
    );
    expect(updatedSelectorSummaries.map(profile => profile.name)).toEqual(['Original', 'Other']);
    expect(updatedSelectorSummaries?.[0]).toMatchObject({
      name: 'Original',
      description: 'Description only',
      updatedAt: updatedDetails.updatedAt,
    });
    expect(
      readCachedQueryData<CombinedProfilesResult>(seeded.keys.listCombined)[seeded.ownerKey][0]
    ).toMatchObject({
      name: 'Original',
      description: 'Description only',
      updatedAt: updatedDetails.updatedAt,
    });
    expect(
      readCachedQueryData<CombinedProfileMetadataResult>(seeded.keys.listCombinedMetadata)[
        seeded.ownerKey
      ][0]
    ).toMatchObject({
      name: 'Original',
      description: 'Description only',
      updatedAt: updatedDetails.updatedAt,
    });
    expect(readCachedQueryData<CloudAgentSettingsData>(seeded.keys.settings)).toBe(
      seeded.settingsData
    );
    expect(readCachedQueryData<RepoBinding[]>(seeded.keys.bindings)).toBe(seeded.bindingsData);
  }
);

it('patches personal profiles in every cached organization combined list on update', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const combinedKeys = [updateOrgId, otherOrgId].map(organizationId => ({
    list: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
    metadata: trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId }),
  }));
  const otherPersonalProfileId = '00000000-0000-4000-8000-000000000005';
  const orgListProfile = {
    ...summaryProfile(otherProfileId, 'Org profile', null),
    ownerType: 'organization' as const,
  };
  const orgMetadataProfile = {
    ...metadataProfile(otherProfileId, 'Org profile', null),
    ownerType: 'organization' as const,
  };
  const orgProfilesListData = [orgListProfile];
  const orgProfilesMetadataData = [orgMetadataProfile];

  const personalListProfile = {
    ...summaryProfile(updateProfileId, 'Personal', 'Old description'),
    ownerType: 'user' as const,
  };
  const personalMetadataProfile = {
    ...metadataProfile(updateProfileId, 'Personal', 'Old description'),
    ownerType: 'user' as const,
  };
  const otherPersonalListProfile = {
    ...summaryProfile(otherPersonalProfileId, 'Other personal', null),
    ownerType: 'user' as const,
  };
  const otherPersonalMetadataProfile = {
    ...metadataProfile(otherPersonalProfileId, 'Other personal', null),
    ownerType: 'user' as const,
  };
  const personalProfilesListData = [personalListProfile, otherPersonalListProfile];
  const personalProfilesMetadataData = [personalMetadataProfile, otherPersonalMetadataProfile];
  for (const key of combinedKeys) {
    queryClient.setQueryData(key.list, {
      orgProfiles: orgProfilesListData,
      personalProfiles: personalProfilesListData,
      effectiveDefaultId: null,
    });
    queryClient.setQueryData(key.metadata, {
      orgProfiles: orgProfilesMetadataData,
      personalProfiles: personalProfilesMetadataData,
      effectiveDefaultId: null,
    });
  }

  const personalListKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  queryClient.setQueryData(personalListKey, [
    summaryProfile(updateProfileId, 'Personal', 'Old description'),
  ]);

  const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const settingsData = settingsWithRepositories([
    {
      repositoryFullName: 'acme/personal',
      repositoryPlatform: 'github',
      profileId: updateProfileId,
      profileName: 'Personal',
      allocation: null,
    },
  ]);
  queryClient.setQueryData(settingsKey, settingsData);
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined });
  const bindingsData: RepoBinding[] = [
    {
      repoFullName: 'acme/personal',
      platform: 'github',
      profileId: updateProfileId,
      profileName: 'Personal',
    },
  ];
  queryClient.setQueryData(bindingsKey, bindingsData);

  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  let update: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutations = useCombinedProfileMutations({ organizationId: updateOrgId });
    update = () =>
      mutations.updateProfile.mutateAsync({
        profileId: updateProfileId,
        name: 'Renamed personal',
        description: 'New description',
      });
  });
  if (!update) throw new Error('Profile update mutation was not registered');
  const beforeUpdate = Date.now();
  await update();
  const afterUpdate = Date.now();

  expect(invalidate).not.toHaveBeenCalled();
  let updatedAt: string | undefined;
  for (const key of combinedKeys) {
    const list = readCachedQueryData<CombinedProfilesResult>(key.list);
    expect(list.personalProfiles.map(profile => profile.name)).toEqual([
      'Other personal',
      'Renamed personal',
    ]);
    expect(list.personalProfiles[0]).toEqual(otherPersonalListProfile);
    expect(list.personalProfiles[1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed personal',
      description: 'New description',
    });
    expect(list.orgProfiles).toBe(orgProfilesListData);

    const metadata = readCachedQueryData<CombinedProfileMetadataResult>(key.metadata);
    expect(metadata.personalProfiles.map(profile => profile.name)).toEqual([
      'Other personal',
      'Renamed personal',
    ]);
    expect(metadata.personalProfiles[0]).toEqual(otherPersonalMetadataProfile);
    expect(metadata.personalProfiles[1]).toMatchObject({
      id: updateProfileId,
      name: 'Renamed personal',
      description: 'New description',
    });
    expect(metadata.orgProfiles).toBe(orgProfilesMetadataData);

    updatedAt ??= list.personalProfiles[1].updatedAt;
    expect(list.personalProfiles[1].updatedAt).toBe(updatedAt);
    expect(metadata.personalProfiles[1].updatedAt).toBe(updatedAt);
  }
  if (!updatedAt) throw new Error('Updated profile timestamp was not patched');
  expect(updatedAt).not.toBe(personalListProfile.updatedAt);
  const parsedUpdatedAt = Date.parse(updatedAt);
  expect(parsedUpdatedAt).toBeGreaterThanOrEqual(beforeUpdate);
  expect(parsedUpdatedAt).toBeLessThanOrEqual(afterUpdate);
  expect(readCachedQueryData<ProfileSummary[]>(personalListKey)[0]).toMatchObject({
    name: 'Renamed personal',
    updatedAt,
  });
  expect(readCachedQueryData<CloudAgentSettingsData>(settingsKey).repositories[0]).toMatchObject({
    profileId: updateProfileId,
    profileName: 'Renamed personal',
  });
  expect(readCachedQueryData<RepoBinding[]>(bindingsKey)[0]).toMatchObject({
    profileId: updateProfileId,
    profileName: 'Renamed personal',
  });
});

it('patches caches for the update input organization', async () => {
  const seeded = seedProfileUpdateCaches(undefined);
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const orgKeys = {
    get: trpc.agentProfiles.get.queryKey({
      profileId: updateProfileId,
      organizationId: updateOrgId,
    }),
    overview: trpc.agentProfiles.overview.queryKey({
      profileId: updateProfileId,
      organizationId: updateOrgId,
    }),
    list: trpc.agentProfiles.list.queryKey({ organizationId: updateOrgId }),
    listMetadata: trpc.agentProfiles.listMetadata.queryKey({ organizationId: updateOrgId }),
    settings: trpc.cloudAgentSettings.get.queryKey({ organizationId: updateOrgId }),
    bindings: trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: updateOrgId }),
  };
  const orgProfileSummary = {
    ...summaryProfile(updateProfileId, 'Org profile', 'Org description'),
    ownerType: 'organization' as const,
  };
  const orgProfileMetadata = {
    ...metadataProfile(updateProfileId, 'Org profile', 'Org description'),
    ownerType: 'organization' as const,
  };
  const orgDetails = detailsProfile(updateProfileId, 'Org profile', 'Org description');
  const orgOverview = overviewProfile(updateProfileId, 'Org profile', 'Org description');
  const orgSettingsData = settingsWithRepositories([
    {
      repositoryFullName: 'acme/org',
      repositoryPlatform: 'github',
      profileId: updateProfileId,
      profileName: 'Org profile',
      allocation: null,
    },
  ]);
  const orgBindingsData: RepoBinding[] = [
    {
      repoFullName: 'acme/org',
      platform: 'github',
      profileId: updateProfileId,
      profileName: 'Org profile',
    },
  ];
  queryClient.setQueryData(orgKeys.get, orgDetails);
  queryClient.setQueryData(orgKeys.overview, orgOverview);
  queryClient.setQueryData(orgKeys.list, [
    summaryProfile(updateProfileId, 'Org profile', 'Org description'),
  ]);
  queryClient.setQueryData(orgKeys.listMetadata, [
    metadataProfile(updateProfileId, 'Org profile', 'Org description'),
  ]);
  queryClient.setQueryData(orgKeys.settings, orgSettingsData);
  queryClient.setQueryData(orgKeys.bindings, orgBindingsData);

  const combinedWithOrg = { ...seeded.combinedListData, orgProfiles: [orgProfileSummary] };
  const combinedMetadataWithOrg = {
    ...seeded.combinedMetadataData,
    orgProfiles: [orgProfileMetadata],
  };
  queryClient.setQueryData(seeded.keys.listCombined, combinedWithOrg);
  queryClient.setQueryData(seeded.keys.listCombinedMetadata, combinedMetadataWithOrg);

  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  let update: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutations = useProfileMutations({ organizationId: updateOrgId });
    update = () =>
      mutations.updateProfile.mutateAsync({
        profileId: updateProfileId,
        name: 'Renamed personal',
        description: 'New description',
      });
  });
  if (!update) throw new Error('Profile update mutation was not registered');
  await update();

  expect(invalidate).not.toHaveBeenCalled();
  expect(readCachedQueryData<ProfileDetails>(seeded.keys.get)).toMatchObject({
    id: updateProfileId,
    name: 'Renamed personal',
    description: 'New description',
  });
  expect(
    readCachedQueryData<CloudAgentSettingsData>(seeded.keys.settings).repositories[0]
  ).toMatchObject({
    profileId: updateProfileId,
    profileName: 'Renamed personal',
  });
  expect(readCachedQueryData<RepoBinding[]>(seeded.keys.bindings)[0]).toMatchObject({
    profileId: updateProfileId,
    profileName: 'Renamed personal',
  });

  expect(queryClient.getQueryData(orgKeys.get)).toBe(orgDetails);
  expect(queryClient.getQueryData(orgKeys.overview)).toBe(orgOverview);
  expect(readCachedQueryData<ProfileSummary[]>(orgKeys.list)[0]).toMatchObject({
    name: 'Org profile',
    description: 'Org description',
  });
  expect(readCachedQueryData<ProfileMetadata[]>(orgKeys.listMetadata)[0]).toMatchObject({
    name: 'Org profile',
    description: 'Org description',
  });
  expect(queryClient.getQueryData(orgKeys.settings)).toBe(orgSettingsData);
  expect(queryClient.getQueryData(orgKeys.bindings)).toBe(orgBindingsData);

  const combined = readCachedQueryData<CombinedProfilesResult>(seeded.keys.listCombined);
  expect(combined.orgProfiles).toEqual([orgProfileSummary]);
  expect(combined.personalProfiles.map(profile => profile.name)).toEqual([
    'Other',
    'Renamed personal',
  ]);
  const combinedMetadata = readCachedQueryData<CombinedProfileMetadataResult>(
    seeded.keys.listCombinedMetadata
  );
  expect(combinedMetadata.orgProfiles).toEqual([orgProfileMetadata]);
  expect(combinedMetadata.personalProfiles.map(profile => profile.name)).toEqual([
    'Other',
    'Renamed personal',
  ]);
});

it('does not populate uncached queries when updating a profile', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const listMetadataKey = trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined });
  queryClient.setQueryData(listMetadataKey, [
    metadataProfile(updateProfileId, 'Original', 'Old description'),
  ]);

  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  let update: (() => Promise<unknown>) | undefined;
  renderHook(() => {
    const mutations = useProfileMutations();
    update = () =>
      mutations.updateProfile.mutateAsync({
        profileId: updateProfileId,
        name: 'Renamed',
      });
  });
  if (!update) throw new Error('Profile update mutation was not registered');
  await update();

  expect(invalidate).not.toHaveBeenCalled();
  expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
  expect(
    queryClient.getQueryData(
      trpc.agentProfiles.get.queryKey({ profileId: updateProfileId, organizationId: undefined })
    )
  ).toBeUndefined();
  expect(
    queryClient.getQueryData(
      trpc.agentProfiles.overview.queryKey({
        profileId: updateProfileId,
        organizationId: undefined,
      })
    )
  ).toBeUndefined();
  expect(
    queryClient.getQueryData(
      trpc.agentProfiles.listCombined.queryKey({ organizationId: updateOrgId })
    )
  ).toBeUndefined();
  expect(
    queryClient.getQueryData(
      trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId: updateOrgId })
    )
  ).toBeUndefined();
  expect(
    queryClient.getQueryData(trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined }))
  ).toBeUndefined();
  expect(
    queryClient.getQueryData(
      trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined })
    )
  ).toBeUndefined();
  expect(readCachedQueryData<ProfileMetadata[]>(listMetadataKey)[0]).toMatchObject({
    name: 'Renamed',
  });
});
