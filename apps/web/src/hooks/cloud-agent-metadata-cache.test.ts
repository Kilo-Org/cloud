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
  useCombinedProfileMutations,
  useCombinedProfiles,
  useProfile,
  useProfileMutations,
  useProfiles,
  useRepoBindings,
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
  { name: 'profile agents', useMetadata: () => useProfile('profile-1') },
  {
    name: 'combined profiles',
    useMetadata: () => useCombinedProfiles({ organizationId: 'org-1' }),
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
    for (const key of combinedKeys) {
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

    for (const key of combinedKeys) {
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    }
  }
);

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
    trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' }),
    trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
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

type ProfileOwnerType = 'user' | 'organization';

function profileSummary(id: string, name: string, description: string | null = null) {
  return {
    id,
    name,
    description,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
    instructionCount: 0,
  };
}

function profileWithOwner(
  id: string,
  name: string,
  description: string | null = null,
  ownerType: ProfileOwnerType = 'user'
) {
  return { ...profileSummary(id, name, description), ownerType };
}

function profileDetails(id: string, name: string, description: string | null) {
  return {
    id,
    name,
    description,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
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

type SettingsRepositoryRow = {
  repositoryFullName: string;
  repositoryPlatform: 'github' | 'gitlab';
  profileId: string | null;
  profileName: string | null;
  allocation: string | null;
};

function settingsWithRepositories(repositories: SettingsRepositoryRow[]) {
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

it('patches personal profile caches across every organization listCombined entry without invalidating', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const personal = profileWithOwner('profile-1', 'Zeta', 'old description');
  const other = profileWithOwner('profile-2', 'Beta', 'other');
  const orgProfile = profileWithOwner('org-profile-1', 'Org', null, 'organization');
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const overviewKey = trpc.agentProfiles.overview.queryKey({ profileId: 'profile-1' });
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const orgListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
  const combinedOrg1Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const combinedOrg2Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
  const combinedOrg3Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-3' });
  const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined });

  queryClient.setQueryData(getKey, profileDetails('profile-1', 'Zeta', 'old description'));
  queryClient.setQueryData(overviewKey, {
    ...profileSummary('profile-1', 'Zeta', 'old description'),
    lastUsedAt: null,
  });
  queryClient.setQueryData(listKey, [other, personal]);
  const orgList = [orgProfile];
  queryClient.setQueryData(orgListKey, orgList);
  queryClient.setQueryData(combinedOrg1Key, {
    orgProfiles: [orgProfile],
    personalProfiles: [other, personal],
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(combinedOrg2Key, {
    orgProfiles: [orgProfile],
    personalProfiles: [other, personal],
    effectiveDefaultId: null,
  });
  const matchingSettingsRow: SettingsRepositoryRow = {
    repositoryFullName: 'kilo/repo-1',
    repositoryPlatform: 'github',
    profileId: 'profile-1',
    profileName: 'Zeta',
    allocation: null,
  };
  const otherSettingsRow: SettingsRepositoryRow = {
    repositoryFullName: 'kilo/repo-2',
    repositoryPlatform: 'github',
    profileId: 'profile-2',
    profileName: 'Beta',
    allocation: null,
  };
  queryClient.setQueryData(
    settingsKey,
    settingsWithRepositories([matchingSettingsRow, otherSettingsRow])
  );
  const matchingBinding = {
    repoFullName: 'kilo/repo-1',
    platform: 'github',
    profileId: 'profile-1',
    profileName: 'Zeta',
  };
  const otherBinding = {
    repoFullName: 'kilo/repo-2',
    platform: 'github',
    profileId: 'profile-2',
    profileName: 'Beta',
  };
  queryClient.setQueryData(bindingsKey, [matchingBinding, otherBinding]);

  const updatedAt = '2026-02-02T03:04:05.000Z';
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(updatedAt));
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const mutations = renderHookResult(() =>
    useCombinedProfileMutations({ organizationId: 'org-1' })
  );
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });

  expect(invalidate).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(getKey)).toMatchObject({
    name: 'Alpha',
    description: 'old description',
    updatedAt,
  });
  expect(queryClient.getQueryData(overviewKey)).toMatchObject({
    name: 'Alpha',
    description: 'old description',
    updatedAt,
  });
  expect(queryClient.getQueryData(listKey)).toEqual([
    expect.objectContaining({ id: 'profile-2', name: 'Beta' }),
    expect.objectContaining({
      id: 'profile-1',
      name: 'Alpha',
      description: 'old description',
      updatedAt,
    }),
  ]);
  expect(queryClient.getQueryData(orgListKey)).toBe(orgList);
  const combinedOrg1 = queryClient.getQueryData<{
    orgProfiles: (typeof orgProfile)[];
    personalProfiles: (typeof personal)[];
  }>(combinedOrg1Key);
  expect(combinedOrg1?.personalProfiles.map(p => [p.id, p.name, p.updatedAt])).toEqual([
    ['profile-2', 'Beta', '2026-01-01T00:00:00.000Z'],
    ['profile-1', 'Alpha', updatedAt],
  ]);
  expect(combinedOrg1?.orgProfiles).toEqual([orgProfile]);
  const combinedOrg2 = queryClient.getQueryData<{
    orgProfiles: (typeof orgProfile)[];
    personalProfiles: (typeof personal)[];
  }>(combinedOrg2Key);
  expect(combinedOrg2?.personalProfiles.map(p => [p.id, p.name, p.updatedAt])).toEqual([
    ['profile-2', 'Beta', '2026-01-01T00:00:00.000Z'],
    ['profile-1', 'Alpha', updatedAt],
  ]);
  expect(queryClient.getQueryData(combinedOrg3Key)).toBeUndefined();
  const settings = queryClient.getQueryData<{ repositories: (typeof matchingSettingsRow)[] }>(
    settingsKey
  );
  expect(settings?.repositories[0]).toMatchObject({ profileName: 'Alpha' });
  expect(settings?.repositories[1]).toBe(otherSettingsRow);
  const bindings = queryClient.getQueryData<(typeof matchingBinding)[]>(bindingsKey);
  expect(bindings?.[0]).toMatchObject({ profileName: 'Alpha' });
  expect(bindings?.[1]).toBe(otherBinding);
});

it('patches organization profile caches and leaves other organizations untouched', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const target = profileWithOwner('profile-1', 'Zeta', 'old', 'organization');
  const orgProfileOther = profileWithOwner('org-profile-2', 'Beta', 'other', 'organization');
  const getKey = trpc.agentProfiles.get.queryKey({
    profileId: 'profile-1',
    organizationId: 'org-1',
  });
  const overviewKey = trpc.agentProfiles.overview.queryKey({
    profileId: 'profile-1',
    organizationId: 'org-1',
  });
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
  const otherListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-2' });
  const combinedOrg1Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const combinedOrg2Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
  const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: 'org-1' });
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: 'org-1' });

  queryClient.setQueryData(getKey, profileDetails('profile-1', 'Zeta', 'old'));
  queryClient.setQueryData(overviewKey, {
    ...profileSummary('profile-1', 'Zeta', 'old'),
    lastUsedAt: null,
  });
  queryClient.setQueryData(listKey, [target, orgProfileOther]);
  const otherList = [profileWithOwner('profile-1', 'Zeta', 'old', 'organization')];
  queryClient.setQueryData(otherListKey, otherList);
  const org2Combined = {
    orgProfiles: [profileWithOwner('profile-1', 'Zeta', 'old', 'organization')],
    personalProfiles: [],
    effectiveDefaultId: null,
  };
  queryClient.setQueryData(combinedOrg2Key, org2Combined);
  queryClient.setQueryData(combinedOrg1Key, {
    orgProfiles: [target, orgProfileOther],
    personalProfiles: [],
    effectiveDefaultId: null,
  });
  const settings = settingsWithRepositories([
    {
      repositoryFullName: 'kilo/repo-1',
      repositoryPlatform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
      allocation: null,
    },
  ]);
  queryClient.setQueryData(settingsKey, settings);
  queryClient.setQueryData(bindingsKey, [
    {
      repoFullName: 'kilo/repo-1',
      platform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
    },
  ]);

  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const mutations = renderHookResult(() =>
    useCombinedProfileMutations({ organizationId: 'org-1' })
  );
  await mutations.updateProfile.mutateAsync({
    profileId: 'profile-1',
    organizationId: 'org-1',
    name: 'Alpha',
  });

  expect(invalidate).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha', description: 'old' });
  expect(queryClient.getQueryData(overviewKey)).toMatchObject({
    name: 'Alpha',
    description: 'old',
  });
  expect(queryClient.getQueryData<Array<{ id: string; name: string }>>(listKey)).toEqual([
    expect.objectContaining({ id: 'profile-1', name: 'Alpha' }),
    expect.objectContaining({ id: 'org-profile-2', name: 'Beta' }),
  ]);
  expect(queryClient.getQueryData(otherListKey)).toBe(otherList);
  expect(queryClient.getQueryData(combinedOrg2Key)).toBe(org2Combined);
  const combinedOrg1 = queryClient.getQueryData<{
    orgProfiles: Array<{ id: string; name: string }>;
    personalProfiles: Array<{ id: string; name: string }>;
  }>(combinedOrg1Key);
  expect(combinedOrg1?.orgProfiles.map(p => [p.id, p.name])).toEqual([
    ['profile-1', 'Alpha'],
    ['org-profile-2', 'Beta'],
  ]);
  const patchedSettings = queryClient.getQueryData<{
    repositories: Array<{ profileName: string }>;
  }>(settingsKey);
  expect(patchedSettings?.repositories[0]).toMatchObject({ profileName: 'Alpha' });
  const patchedBindings = queryClient.getQueryData<Array<{ profileName: string }>>(bindingsKey);
  expect(patchedBindings?.[0]).toMatchObject({ profileName: 'Alpha' });
});

it('patches description without touching settings or bindings in useProfileMutations', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const personal = profileWithOwner('profile-1', 'Zeta', 'old');
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const overviewKey = trpc.agentProfiles.overview.queryKey({ profileId: 'profile-1' });
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const combinedOrg1Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined });

  queryClient.setQueryData(getKey, profileDetails('profile-1', 'Zeta', 'old'));
  queryClient.setQueryData(overviewKey, {
    ...profileSummary('profile-1', 'Zeta', 'old'),
    lastUsedAt: null,
  });
  queryClient.setQueryData(listKey, [personal]);
  queryClient.setQueryData(combinedOrg1Key, {
    orgProfiles: [],
    personalProfiles: [personal],
    effectiveDefaultId: null,
  });
  const settings = settingsWithRepositories([
    {
      repositoryFullName: 'kilo/repo-1',
      repositoryPlatform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
      allocation: null,
    },
  ]);
  const bindings = [
    {
      repoFullName: 'kilo/repo-1',
      platform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
    },
  ];
  queryClient.setQueryData(settingsKey, settings);
  queryClient.setQueryData(bindingsKey, bindings);

  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({
    profileId: 'profile-1',
    description: 'new description',
  });

  expect(invalidate).not.toHaveBeenCalled();
  expect(queryClient.getQueryData(getKey)).toMatchObject({
    name: 'Zeta',
    description: 'new description',
  });
  expect(queryClient.getQueryData(overviewKey)).toMatchObject({
    name: 'Zeta',
    description: 'new description',
  });
  expect(
    queryClient.getQueryData<Array<{ name: string; description: string | null }>>(listKey)
  ).toEqual([expect.objectContaining({ name: 'Zeta', description: 'new description' })]);
  expect(
    queryClient.getQueryData<{
      personalProfiles: Array<{ name: string; description: string | null }>;
    }>(combinedOrg1Key)?.personalProfiles
  ).toEqual([expect.objectContaining({ name: 'Zeta', description: 'new description' })]);
  expect(queryClient.getQueryData(settingsKey)).toBe(settings);
  expect(queryClient.getQueryData(bindingsKey)).toBe(bindings);
});

it('preserves pending invalidations instead of clearing them with a cache patch', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const personal = profileWithOwner('profile-1', 'Zeta', 'old');
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const combinedOrg1Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const combinedOrg2Key = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-2' });
  const combinedOrg2 = {
    orgProfiles: [],
    personalProfiles: [profileWithOwner('profile-1', 'Zeta', 'old')],
    effectiveDefaultId: null,
  };
  queryClient.setQueryData(listKey, [personal]);
  queryClient.setQueryData(combinedOrg1Key, {
    orgProfiles: [],
    personalProfiles: [personal],
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(combinedOrg2Key, combinedOrg2);
  await queryClient.invalidateQueries({ queryKey: listKey, refetchType: 'none' });
  await queryClient.invalidateQueries({ queryKey: combinedOrg2Key, refetchType: 'none' });

  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });

  expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
  expect(queryClient.getQueryData(listKey)).toEqual([personal]);
  expect(queryClient.getQueryState(combinedOrg2Key)?.isInvalidated).toBe(true);
  expect(queryClient.getQueryData(combinedOrg2Key)).toBe(combinedOrg2);
  const combinedOrg1 = queryClient.getQueryData<{
    personalProfiles: Array<{ id: string; name: string }>;
  }>(combinedOrg1Key);
  expect(combinedOrg1?.personalProfiles).toEqual([
    expect.objectContaining({ id: 'profile-1', name: 'Alpha' }),
  ]);
});

it('cancels an in-flight profile refetch so it cannot overwrite patched metadata', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const cached = profileDetails('profile-1', 'Zeta', 'old');
  queryClient.setQueryData(getKey, cached);

  let resolveStale: ((data: typeof cached) => void) | undefined;
  const inFlight = queryClient.fetchQuery({
    queryKey: getKey,
    queryFn: () =>
      new Promise<typeof cached>(resolve => {
        resolveStale = resolve;
      }),
    staleTime: 0,
  });
  void inFlight.catch(() => undefined);
  await flushPendingMicrotasks();
  expect(resolveStale).toBeDefined();
  expect(queryClient.getQueryState(getKey)?.fetchStatus).toBe('fetching');

  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });

  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha' });
  resolveStale?.(cached);
  await flushPendingMicrotasks();
  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha' });
});

it('refetches an active unpopulated profile query instead of accepting a stale in-flight response', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const stale = profileDetails('profile-1', 'Zeta', 'old');
  const fresh = profileDetails('profile-1', 'Alpha', 'old');
  const resolvers: Array<(data: typeof stale) => void> = [];
  const queryFn = jest.fn(
    () =>
      new Promise<typeof stale>(resolve => {
        resolvers.push(resolve);
      })
  );

  const observer = new QueryObserver(queryClient, { queryKey: getKey, queryFn });
  const unsubscribe = observer.subscribe(() => {});
  await flushPendingMicrotasks();
  expect(queryFn).toHaveBeenCalledTimes(1);

  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });
  await flushPendingMicrotasks();
  expect(queryFn).toHaveBeenCalledTimes(2);

  resolvers[0]?.(stale);
  await flushPendingMicrotasks();
  expect(queryClient.getQueryData(getKey)).toBeUndefined();

  resolvers[1]?.(fresh);
  await flushPendingMicrotasks();
  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha' });
  unsubscribe();
});

it('re-invalidates a canceled in-flight refetch on a populated query with an active observer', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const cached = profileDetails('profile-1', 'Zeta', 'old');
  const stale = profileDetails('profile-1', 'Zeta', 'stale');
  const fresh = {
    ...profileDetails('profile-1', 'Alpha', 'old'),
    description: 'concurrent server change',
    updatedAt: '2026-03-03T00:00:00.000Z',
  };
  queryClient.setQueryData(getKey, cached);
  const resolvers: Array<(data: typeof cached) => void> = [];
  const queryFn = jest.fn(
    () =>
      new Promise<typeof cached>(resolve => {
        resolvers.push(resolve);
      })
  );

  const observer = new QueryObserver(queryClient, { queryKey: getKey, queryFn, staleTime: 0 });
  const unsubscribe = observer.subscribe(() => {});
  await flushPendingMicrotasks();
  expect(queryFn).toHaveBeenCalledTimes(1);
  expect(queryClient.getQueryState(getKey)?.fetchStatus).toBe('fetching');

  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });
  await flushPendingMicrotasks();
  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha', description: 'old' });

  resolvers[0]?.(stale);
  await flushPendingMicrotasks();
  expect(queryClient.getQueryData(getKey)).toMatchObject({ name: 'Alpha', description: 'old' });

  resolvers[1]?.(fresh);
  await flushPendingMicrotasks();
  expect(queryClient.getQueryData(getKey)).toEqual(fresh);
  unsubscribe();
});

it('preserves query freshness timestamps when patching metadata', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const personal = profileWithOwner('profile-1', 'Zeta', 'old');
  const getKey = trpc.agentProfiles.get.queryKey({ profileId: 'profile-1' });
  const overviewKey = trpc.agentProfiles.overview.queryKey({ profileId: 'profile-1' });
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const combinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const settingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const bindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined });

  const seeded: Array<[readonly unknown[], unknown, number]> = [
    [getKey, profileDetails('profile-1', 'Zeta', 'old'), 1_000],
    [overviewKey, { ...profileSummary('profile-1', 'Zeta', 'old'), lastUsedAt: null }, 2_000],
    [listKey, [personal], 3_000],
    [
      combinedKey,
      { orgProfiles: [], personalProfiles: [personal], effectiveDefaultId: null },
      4_000,
    ],
    [
      settingsKey,
      settingsWithRepositories([
        {
          repositoryFullName: 'kilo/repo-1',
          repositoryPlatform: 'github',
          profileId: 'profile-1',
          profileName: 'Zeta',
          allocation: null,
        },
      ]),
      5_000,
    ],
    [
      bindingsKey,
      [
        {
          repoFullName: 'kilo/repo-1',
          platform: 'github',
          profileId: 'profile-1',
          profileName: 'Zeta',
        },
      ],
      6_000,
    ],
  ];
  for (const [key, data, updatedAt] of seeded) {
    queryClient.setQueryData(key, data, { updatedAt });
  }

  jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });

  for (const [key, , updatedAt] of seeded) {
    expect(queryClient.getQueryState(key)?.dataUpdatedAt).toBe(updatedAt);
  }
  expect(queryClient.getQueryData(getKey)).toMatchObject({
    name: 'Alpha',
    updatedAt: '2023-11-14T22:13:20.000Z',
  });
  expect(queryClient.getQueryData(listKey)).toEqual([
    expect.objectContaining({ id: 'profile-1', name: 'Alpha' }),
  ]);
});

it('patches personal caches when the update omits organizationId even with an organization-scoped hook', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const personal = profileWithOwner('profile-1', 'Zeta', 'old');
  const orgProfile = profileWithOwner('profile-1', 'Zeta', 'old', 'organization');
  const personalListKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  const orgListKey = trpc.agentProfiles.list.queryKey({ organizationId: 'org-1' });
  const combinedKey = trpc.agentProfiles.listCombined.queryKey({ organizationId: 'org-1' });
  const personalSettingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: undefined });
  const orgSettingsKey = trpc.cloudAgentSettings.get.queryKey({ organizationId: 'org-1' });
  const personalBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({
    organizationId: undefined,
  });
  const orgBindingsKey = trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: 'org-1' });
  const personalSettings = settingsWithRepositories([
    {
      repositoryFullName: 'kilo/personal-repo',
      repositoryPlatform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
      allocation: null,
    },
  ]);
  const orgSettings = settingsWithRepositories([
    {
      repositoryFullName: 'kilo/org-repo',
      repositoryPlatform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
      allocation: null,
    },
  ]);
  const personalBindings = [
    {
      repoFullName: 'kilo/personal-repo',
      platform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
    },
  ];
  const orgBindings = [
    {
      repoFullName: 'kilo/org-repo',
      platform: 'github',
      profileId: 'profile-1',
      profileName: 'Zeta',
    },
  ];
  queryClient.setQueryData(personalListKey, [personal]);
  queryClient.setQueryData(orgListKey, [orgProfile]);
  queryClient.setQueryData(combinedKey, {
    orgProfiles: [orgProfile],
    personalProfiles: [personal],
    effectiveDefaultId: null,
  });
  queryClient.setQueryData(personalSettingsKey, personalSettings);
  queryClient.setQueryData(orgSettingsKey, orgSettings);
  queryClient.setQueryData(personalBindingsKey, personalBindings);
  queryClient.setQueryData(orgBindingsKey, orgBindings);

  const mutations = renderHookResult(() => useProfileMutations({ organizationId: 'org-1' }));
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Alpha' });

  expect(queryClient.getQueryData(personalListKey)).toEqual([
    expect.objectContaining({ id: 'profile-1', name: 'Alpha' }),
  ]);
  const combined = queryClient.getQueryData<{
    orgProfiles: Array<{ id: string; name: string }>;
    personalProfiles: Array<{ id: string; name: string }>;
  }>(combinedKey);
  expect(combined?.personalProfiles).toEqual([
    expect.objectContaining({ id: 'profile-1', name: 'Alpha' }),
  ]);
  expect(combined?.orgProfiles).toEqual([orgProfile]);
  expect(queryClient.getQueryData(orgListKey)).toEqual([orgProfile]);
  expect(queryClient.getQueryData(personalSettingsKey)).toMatchObject({
    repositories: [expect.objectContaining({ profileName: 'Alpha' })],
  });
  expect(queryClient.getQueryData(orgSettingsKey)).toBe(orgSettings);
  expect(queryClient.getQueryData(personalBindingsKey)).toEqual([
    expect.objectContaining({ profileName: 'Alpha' }),
  ]);
  expect(queryClient.getQueryData(orgBindingsKey)).toBe(orgBindings);
});

it('keeps server-provided profile order instead of re-sorting renamed metadata', async () => {
  const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
  const listKey = trpc.agentProfiles.list.queryKey({ organizationId: undefined });
  queryClient.setQueryData(listKey, [
    profileWithOwner('profile-1', 'Alpha', 'old'),
    profileWithOwner('profile-2', 'Zeta', 'other'),
  ]);

  const mutations = renderHookResult(() => useProfileMutations());
  await mutations.updateProfile.mutateAsync({ profileId: 'profile-1', name: 'Zzz' });

  expect(
    queryClient
      .getQueryData<Array<{ id: string; name: string }>>(listKey)
      ?.map(profile => [profile.id, profile.name])
  ).toEqual([
    ['profile-1', 'Zzz'],
    ['profile-2', 'Zeta'],
  ]);

  queryClient.setQueryData(listKey, [
    profileWithOwner('profile-3', 'Zeta', 'old'),
    profileWithOwner('profile-4', 'Alpha', 'other'),
  ]);
  await mutations.updateProfile.mutateAsync({
    profileId: 'profile-3',
    name: 'Zeta',
    description: 'new',
  });

  expect(
    queryClient
      .getQueryData<Array<{ id: string; name: string; description: string | null }>>(listKey)
      ?.map(profile => [profile.id, profile.name, profile.description])
  ).toEqual([
    ['profile-3', 'Zeta', 'new'],
    ['profile-4', 'Alpha', 'other'],
  ]);
});
