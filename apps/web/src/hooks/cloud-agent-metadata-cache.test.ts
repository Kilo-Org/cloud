import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  type QueryObserverOptions,
} from '@tanstack/react-query';
import { createTRPCClient, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import {
  useCloudAgentModelSelectorList,
  useModelSelectorList,
} from '@/lib/hooks/use-openrouter-models';
import { TRPCProvider } from '@/lib/trpc/utils';
import { CLOUD_AGENT_METADATA_STALE_TIME } from '@/lib/cloud-agent/constants';
import { useBuiltinAgentSettings } from './useCloudAgentSettings';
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
  parseHTML: (html: string) => { window: Record<string, any>; document: Document };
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
  const selectionOptions = (model: string | undefined, chatKey: string) =>
    readQueryOptions(() =>
      useCloudAgentModelSelectorList({
        organizationId: 'org-1',
        enabled: true,
        model,
        chatKey,
        cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
      })
    );
  const first = selectionOptions('test/first', 'session-1');
  const otherModel = selectionOptions('test/other', 'session-1');
  const otherChat = selectionOptions('test/first', 'session-2');
  const noModel = selectionOptions(undefined, 'session-1');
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
  const selectionOptions = (model: string, chatKey: string) =>
    readQueryOptions(() =>
      useCloudAgentModelSelectorList({
        organizationId: 'org-1',
        enabled: true,
        model,
        chatKey,
        cacheTime: CLOUD_AGENT_METADATA_STALE_TIME,
      })
    );
  const request = jest.fn(async () => ({ data: [{ id: 'test/first' }] }));
  const first = { ...selectionOptions('test/first', 'session-1'), queryFn: request };
  const otherModel = { ...selectionOptions('test/other', 'session-1'), queryFn: request };
  const otherChat = { ...selectionOptions('test/first', 'session-2'), queryFn: request };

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
      chatKey: 'session-1',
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
      chatKey: 'session-1',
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
      chatKey: 'session-1',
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
        chatKey: 'session-1',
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
    trpc.cloudAgentSettings.get.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: 'org-1' }),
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

function profileFields(id: string, name: string, description: string | null = null) {
  return {
    id,
    name,
    description,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function profileSummaryFields(id: string, name: string, description: string | null = null) {
  return {
    ...profileFields(id, name, description),
    varCount: 2,
    commandCount: 3,
    mcpServerCount: 4,
    skillCount: 5,
    agentCount: 6,
    kiloCommandCount: 7,
    instructionCount: 8,
  };
}

function emptyProfileCollections() {
  return {
    vars: [],
    commands: [],
    mcpServers: [],
    skills: [],
    agents: [],
    kiloCommands: [],
    instructions: [],
  };
}

function settingsCache(
  repositories: Array<{
    repositoryFullName: string;
    repositoryPlatform: 'github' | 'gitlab';
    profileId: string | null;
    profileName: string | null;
    allocation: string | null;
  }>
) {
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

it('patches personal profile metadata caches in place after a name update', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
  const personalScope = { organizationId: undefined };
  const personalId = '00000000-0000-4000-8000-000000000001';
  const otherSeeded = profileFields('00000000-0000-4000-8000-000000000002', 'Alpha');
  const renamedSeeded = profileFields(personalId, 'Zed');
  const summarySeeded = profileSummaryFields(personalId, 'Zed');
  const overviewSeeded = {
    ...profileSummaryFields(personalId, 'Zed'),
    lastUsedAt: '2026-01-02T00:00:00.000Z',
  };
  const getSeeded = {
    ...profileFields(personalId, 'Zed'),
    lastUsedAt: null,
    ...emptyProfileCollections(),
    vars: [
      {
        key: 'SECRET',
        value: 'masked',
        isSecret: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };

  const personalListKey = trpc.agentProfiles.list.queryKey(personalScope);
  const personalMetadataKey = trpc.agentProfiles.listMetadata.queryKey(personalScope);
  const orgListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: personalId, ...personalScope });
  const overviewKey = trpc.agentProfiles.overview.queryKey({
    profileId: personalId,
    ...personalScope,
  });
  const orgOneCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const orgTwoCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
  const orgOneMetadataKey = trpc.agentProfiles.listCombinedMetadata.queryKey({
    organizationId: 'org-1',
  });
  const personalSettingsKey = trpc.cloudAgentSettings.get.queryKey(personalScope);
  const orgSettingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: 'org-1' });
  const personalBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey(personalScope);
  const orgBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: 'org-1' });

  queryClient.setQueryData(personalListKey, [
    summarySeeded,
    profileSummaryFields(otherSeeded.id, 'Alpha'),
  ]);
  queryClient.setQueryData(personalMetadataKey, [renamedSeeded, otherSeeded]);
  queryClient.setQueryData(orgListKey, [profileSummaryFields(personalId, 'Zed')]);
  queryClient.setQueryData(getKey, getSeeded);
  queryClient.setQueryData(overviewKey, overviewSeeded);
  const orgProfilesSeeded = [
    {
      ...profileSummaryFields('00000000-0000-4000-8000-000000000003', 'Org'),
      ownerType: 'organization' as const,
    },
  ];
  const personalSeeded = { ...summarySeeded, ownerType: 'user' as const };
  const otherPersonalSeeded = {
    ...profileSummaryFields(otherSeeded.id, 'Alpha'),
    ownerType: 'user' as const,
  };
  const personalMetadataSeeded = { ...renamedSeeded, ownerType: 'user' as const };
  queryClient.setQueryData(orgOneCombinedKey, {
    orgProfiles: orgProfilesSeeded,
    personalProfiles: [personalSeeded, otherPersonalSeeded],
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(orgTwoCombinedKey, {
    orgProfiles: [],
    personalProfiles: [personalSeeded],
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(orgOneMetadataKey, {
    orgProfiles: [],
    personalProfiles: [personalMetadataSeeded],
    effectiveDefaultId: null,
  });
  const personalSettingsSeeded = settingsCache([
    {
      repositoryFullName: 'owner/repo',
      repositoryPlatform: 'github',
      profileId: personalId,
      profileName: 'Zed',
      allocation: 'large',
    },
    {
      repositoryFullName: 'owner/other',
      repositoryPlatform: 'github',
      profileId: null,
      profileName: null,
      allocation: null,
    },
  ]);
  const orgSettingsSeeded = settingsCache([
    {
      repositoryFullName: 'owner/org-repo',
      repositoryPlatform: 'github',
      profileId: personalId,
      profileName: 'Zed',
      allocation: null,
    },
  ]);
  queryClient.setQueryData(personalSettingsKey, personalSettingsSeeded);
  queryClient.setQueryData(orgSettingsKey, orgSettingsSeeded);
  const personalBindingsSeeded = [
    {
      repoFullName: 'owner/repo',
      platform: 'github',
      profileId: personalId,
      profileName: 'Zed',
    },
  ];
  const orgBindingsSeeded = [
    {
      repoFullName: 'owner/org-repo',
      platform: 'github',
      profileId: personalId,
      profileName: 'Zed',
    },
  ];
  queryClient.setQueryData(personalBindingsKey, personalBindingsSeeded);
  queryClient.setQueryData(orgBindingsKey, orgBindingsSeeded);

  const mutations = renderHookResult(() =>
    useCombinedProfileMutations({ organizationId: 'org-1' })
  );
  await mutations.updateProfile.mutateAsync({ profileId: personalId, name: 'Middle' });

  expect(invalidateSpy).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(personalListKey)).toEqual([
    expect.objectContaining({ id: otherSeeded.id, name: 'Alpha' }),
    expect.objectContaining({ id: personalId, name: 'Middle', varCount: 2 }),
  ]);
  expect(queryClient.getQueryData(personalMetadataKey)).toEqual([
    expect.objectContaining({ id: otherSeeded.id, name: 'Alpha' }),
    expect.objectContaining({ id: personalId, name: 'Middle' }),
  ]);
  expect(queryClient.getQueryData(orgListKey)).toEqual([
    expect.objectContaining({ id: personalId, name: 'Zed' }),
  ]);
  expect(queryClient.getQueryData(getKey)).toEqual({
    ...getSeeded,
    name: 'Middle',
    vars: getSeeded.vars,
  });
  expect(queryClient.getQueryData(overviewKey)).toEqual({
    ...overviewSeeded,
    name: 'Middle',
    lastUsedAt: overviewSeeded.lastUsedAt,
  });
  expect(queryClient.getQueryData(orgOneCombinedKey)).toEqual({
    orgProfiles: orgProfilesSeeded,
    personalProfiles: [
      expect.objectContaining({ id: otherSeeded.id, name: 'Alpha' }),
      expect.objectContaining({ id: personalId, name: 'Middle' }),
    ],
    effectiveDefaultId: null,
  });
  expect(queryClient.getQueryData(orgTwoCombinedKey)).toEqual({
    orgProfiles: [],
    personalProfiles: [expect.objectContaining({ id: personalId, name: 'Middle' })],
    effectiveDefaultId: null,
  });
  expect(queryClient.getQueryData(orgOneMetadataKey)).toEqual({
    orgProfiles: [],
    personalProfiles: [expect.objectContaining({ id: personalId, name: 'Middle' })],
    effectiveDefaultId: null,
  });
  expect(queryClient.getQueryData(personalSettingsKey)).toEqual({
    ...personalSettingsSeeded,
    repositories: [
      expect.objectContaining({
        profileId: personalId,
        profileName: 'Middle',
        allocation: 'large',
      }),
      personalSettingsSeeded.repositories[1],
    ],
  });
  expect(queryClient.getQueryData(orgSettingsKey)).toBe(orgSettingsSeeded);
  expect(queryClient.getQueryData(personalBindingsKey)).toEqual([
    { ...personalBindingsSeeded[0], profileName: 'Middle' },
  ]);
  expect(queryClient.getQueryData(orgBindingsKey)).toBe(orgBindingsSeeded);
  expect(
    queryClient.getQueryState(trpc.agentProfiles.listMetadata.queryKey({ organizationId: 'org-2' }))
  ).toBeUndefined();
});

it('patches only org-scoped metadata after a description-only update', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
  const profileId = '00000000-0000-4000-8000-000000000004';
  const scope = { organizationId: 'org-1' };
  const seeded = profileFields(profileId, 'Org One', null);
  const other = profileFields('00000000-0000-4000-8000-000000000005', 'Aardvark', null);
  const summarySeeded = profileSummaryFields(profileId, 'Org One', null);
  const otherSummary = profileSummaryFields(other.id, 'Aardvark', null);
  const overviewSeeded = {
    ...profileSummaryFields(profileId, 'Org One', null),
    lastUsedAt: null,
  };
  const orgOneCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const orgTwoCombinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
  const personalListKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const orgListKey = trpc.agentProfiles.list.queryKey(scope);
  const orgMetadataKey = trpc.agentProfiles.listMetadata.queryKey(scope);
  const getKey = trpc.agentProfiles.get.queryKey({ profileId, ...scope });
  const overviewKey = trpc.agentProfiles.overview.queryKey({ profileId, ...scope });
  const orgSettingsKey = trpc.cloudAgentSettings.get.queryKey(scope);
  const personalSettingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const orgBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey(scope);
  const personalBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({
    organizationId: undefined,
  });

  const seededOrg = { ...summarySeeded, ownerType: 'organization' as const };
  const otherOrg = { ...otherSummary, ownerType: 'organization' as const };
  const personalProfilesSeeded = [{ ...summarySeeded, ownerType: 'user' as const }];
  queryClient.setQueryData(personalListKey, [summarySeeded]);
  queryClient.setQueryData(orgListKey, [otherSummary, summarySeeded]);
  queryClient.setQueryData(orgMetadataKey, [other, seeded]);
  queryClient.setQueryData(getKey, {
    ...seeded,
    lastUsedAt: null,
    ...emptyProfileCollections(),
  });
  queryClient.setQueryData(overviewKey, overviewSeeded);
  queryClient.setQueryData(orgOneCombinedKey, {
    orgProfiles: [otherOrg, seededOrg],
    personalProfiles: personalProfilesSeeded,
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(orgTwoCombinedKey, {
    orgProfiles: [seededOrg],
    personalProfiles: [],
    effectiveDefaultId: null,
  });
  const orgSettingsSeeded = settingsCache([
    {
      repositoryFullName: 'owner/repo',
      repositoryPlatform: 'github',
      profileId,
      profileName: 'Org One',
      allocation: null,
    },
  ]);
  const personalSettingsSeeded = {
    ...orgSettingsSeeded,
    repositories: [{ ...orgSettingsSeeded.repositories[0] }],
  };
  const orgBindingsSeeded = [
    { repoFullName: 'owner/repo', platform: 'github', profileId, profileName: 'Org One' },
  ];
  const personalBindingsSeeded = [{ ...orgBindingsSeeded[0] }];
  queryClient.setQueryData(orgSettingsKey, orgSettingsSeeded);
  queryClient.setQueryData(personalSettingsKey, personalSettingsSeeded);
  queryClient.setQueryData(orgBindingsKey, orgBindingsSeeded);
  queryClient.setQueryData(personalBindingsKey, personalBindingsSeeded);

  const mutations = renderHookResult(() => useProfileMutations({ organizationId: 'org-1' }));
  await mutations.updateProfile.mutateAsync({
    profileId,
    organizationId: 'org-1',
    description: 'Updated description',
  });

  expect(invalidateSpy).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(orgListKey)).toEqual([
    expect.objectContaining({ id: other.id, name: 'Aardvark' }),
    expect.objectContaining({
      id: profileId,
      name: 'Org One',
      description: 'Updated description',
      varCount: 2,
    }),
  ]);
  expect(queryClient.getQueryData(orgMetadataKey)).toEqual([
    expect.objectContaining({ id: other.id, name: 'Aardvark' }),
    expect.objectContaining({ id: profileId, description: 'Updated description' }),
  ]);
  expect(queryClient.getQueryData(getKey)).toEqual(
    expect.objectContaining({ id: profileId, description: 'Updated description', vars: [] })
  );
  expect(queryClient.getQueryData(overviewKey)).toEqual({
    ...overviewSeeded,
    description: 'Updated description',
    lastUsedAt: null,
  });
  expect(queryClient.getQueryData(orgOneCombinedKey)).toEqual({
    orgProfiles: [
      expect.objectContaining({ id: other.id, name: 'Aardvark' }),
      expect.objectContaining({ id: profileId, description: 'Updated description' }),
    ],
    personalProfiles: personalProfilesSeeded,
    effectiveDefaultId: null,
  });
  expect(queryClient.getQueryData(orgTwoCombinedKey)).toEqual({
    orgProfiles: [seededOrg],
    personalProfiles: [],
    effectiveDefaultId: null,
  });
  expect(queryClient.getQueryData(personalListKey)).toEqual([summarySeeded]);
  expect(queryClient.getQueryData(orgSettingsKey)).toBe(orgSettingsSeeded);
  expect(queryClient.getQueryData(personalSettingsKey)).toBe(personalSettingsSeeded);
  expect(queryClient.getQueryData(orgBindingsKey)).toBe(orgBindingsSeeded);
  expect(queryClient.getQueryData(personalBindingsKey)).toBe(personalBindingsSeeded);
});

it('patches org name updates in settings and repo bindings without invalidating', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
  const profileId = '00000000-0000-4000-8000-000000000006';
  const scope = { organizationId: 'org-1' };
  const orgListKey = trpc.agentProfiles.list.queryKey(scope);
  const orgSettingsKey = trpc.cloudAgentSettings.get.queryKey(scope);
  const personalSettingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const orgBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey(scope);
  const profile = profileSummaryFields(profileId, 'Old Name');
  queryClient.setQueryData(orgListKey, [profile]);
  const settings = settingsCache([
    {
      repositoryFullName: 'owner/repo',
      repositoryPlatform: 'github',
      profileId,
      profileName: 'Old Name',
      allocation: null,
    },
  ]);
  const personalSettings = { ...settings, repositories: [{ ...settings.repositories[0] }] };
  const bindings = [
    { repoFullName: 'owner/repo', platform: 'github', profileId, profileName: 'Old Name' },
  ];
  queryClient.setQueryData(orgSettingsKey, settings);
  queryClient.setQueryData(personalSettingsKey, personalSettings);
  queryClient.setQueryData(orgBindingsKey, bindings);

  const mutations = renderHookResult(() => useProfileMutations({ organizationId: 'org-1' }));
  await mutations.updateProfile.mutateAsync({
    profileId,
    organizationId: 'org-1',
    name: 'New Name',
  });

  expect(invalidateSpy).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(orgListKey)).toEqual([
    expect.objectContaining({ id: profileId, name: 'New Name' }),
  ]);
  expect(queryClient.getQueryData(orgSettingsKey)).toEqual({
    ...settings,
    repositories: [expect.objectContaining({ profileId, profileName: 'New Name' })],
  });
  expect(queryClient.getQueryData(personalSettingsKey)).toBe(personalSettings);
  expect(queryClient.getQueryData(orgBindingsKey)).toEqual([
    { ...bindings[0], profileName: 'New Name' },
  ]);
});
