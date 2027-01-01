import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import type { ClientUser } from '@/lib/user/client-user';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  UtsBrowserStatusContext,
  type UtsBrowserStatus,
} from '@/components/auth/uts-browser-status-context';
import {
  useCombinedProfileMetadata,
  useCombinedProfileMutations,
  useCombinedProfiles,
  useProfile,
  useProfileAgents,
  useProfileCommands,
  useProfileInstructions,
  useProfileKiloCommands,
  useProfileMcpServers,
  useProfileMetadata,
  useProfileMutations,
  useProfileOverview,
  useProfileSelectorSummaries,
  useProfileSkills,
  useProfileVars,
  useProfiles,
  useRepoBindings,
  type ProfileDetails,
  type ProfileSkill,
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
          observer.next({ result: { data: { success: true } } });
          observer.complete();
        }),
    ],
  });
});

afterEach(() => {
  queryClient.clear();
  jest.restoreAllMocks();
});

function renderMutations<T>(useHook: () => T): T {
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

const viewerUser = {
  id: 'viewer-id',
  google_user_name: 'Viewer',
  google_user_email: 'viewer@example.com',
  is_admin: false,
} as unknown as ClientUser;

function activeStatus(overrides: Partial<UtsBrowserStatus> = {}): UtsBrowserStatus {
  return {
    status: 'authenticated',
    family: 'uts',
    isNewUser: false,
    viewerAttempt: null,
    checkSettled: true,
    seedRetired: true,
    viewerRetained: true,
    identityReset: 0,
    viewerUser,
    ...overrides,
  };
}

function renderProfileQuery(useHook: () => unknown, status: UtsBrowserStatus | null) {
  function Probe() {
    useHook();
    return null;
  }
  queryClient.clear();
  const probe = createElement(Probe);
  const content =
    status === null
      ? probe
      : createElement(UtsBrowserStatusContext.Provider, { value: status }, probe);
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, { trpcClient, queryClient, children: content })
    )
  );
  const query = queryClient.getQueryCache().getAll().at(-1);
  if (!query) throw new Error('Profile query was not registered');
  return {
    queryKey: query.queryKey,
    enabled: (query.options as { enabled?: unknown }).enabled,
  };
}

type ProfileQueryState = {
  isLoading: boolean;
  data?: unknown;
  status: string;
  isPending: boolean;
  fetchStatus: string;
};

function renderProfileQueryState(
  useHook: () => ProfileQueryState,
  status: UtsBrowserStatus,
  seed?: () => void
) {
  let result: ProfileQueryState | undefined;
  function Probe() {
    result = useHook();
    return null;
  }
  queryClient.clear();
  seed?.();
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(TRPCProvider, {
        trpcClient,
        queryClient,
        children: createElement(
          UtsBrowserStatusContext.Provider,
          { value: status },
          createElement(Probe)
        ),
      })
    )
  );
  if (result === undefined) throw new Error('Hook did not return a result');
  return result;
}

function captureInvalidations() {
  const keys: unknown[] = [];
  jest.spyOn(queryClient, 'invalidateQueries').mockImplementation((filters = {}) => {
    keys.push(filters.queryKey);
    return Promise.resolve();
  });
  return keys;
}

const profileId = 'profile-1';
const organizationId = 'org-1';

type ProfileQueryCase = {
  name: string;
  useHook: () => unknown;
  baseKey: readonly unknown[];
};

describe('cloud agent profile query cache scope', () => {
  const trpcForKeys = () => createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });

  function profileQueryCases(): ProfileQueryCase[] {
    const trpc = trpcForKeys();
    return [
      {
        name: 'useProfiles',
        useHook: () => useProfiles(),
        baseKey: trpc.agentProfiles.list.queryKey({ organizationId: undefined }),
      },
      {
        name: 'useProfileMetadata',
        useHook: () => useProfileMetadata(),
        baseKey: trpc.agentProfiles.listMetadata.queryKey({ organizationId: undefined }),
      },
      {
        name: 'useProfileSelectorSummaries',
        useHook: () => useProfileSelectorSummaries(),
        baseKey: trpc.agentProfiles.listSelectorSummaries.queryKey({ organizationId: undefined }),
      },
      {
        name: 'useProfile',
        useHook: () => useProfile(profileId),
        baseKey: trpc.agentProfiles.get.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileOverview',
        useHook: () => useProfileOverview(profileId),
        baseKey: trpc.agentProfiles.overview.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileVars',
        useHook: () => useProfileVars(profileId),
        baseKey: trpc.agentProfiles.vars.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileCommands',
        useHook: () => useProfileCommands(profileId),
        baseKey: trpc.agentProfiles.commands.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileMcpServers',
        useHook: () => useProfileMcpServers(profileId),
        baseKey: trpc.agentProfiles.mcpServers.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileSkills',
        useHook: () => useProfileSkills(profileId),
        baseKey: trpc.agentProfiles.skills.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileAgents',
        useHook: () => useProfileAgents(profileId),
        baseKey: trpc.agentProfiles.agents.queryKey({ profileId, organizationId: undefined }),
      },
      {
        name: 'useProfileKiloCommands',
        useHook: () => useProfileKiloCommands(profileId),
        baseKey: trpc.agentProfiles.kiloCommands.queryKey({
          profileId,
          organizationId: undefined,
        }),
      },
      {
        name: 'useProfileInstructions',
        useHook: () => useProfileInstructions(profileId),
        baseKey: trpc.agentProfiles.instructions.queryKey({
          profileId,
          organizationId: undefined,
        }),
      },
      {
        name: 'useCombinedProfiles',
        useHook: () => useCombinedProfiles({ organizationId }),
        baseKey: trpc.agentProfiles.listCombined.queryKey({ organizationId }),
      },
      {
        name: 'useCombinedProfileMetadata',
        useHook: () => useCombinedProfileMetadata({ organizationId }),
        baseKey: trpc.agentProfiles.listCombinedMetadata.queryKey({ organizationId }),
      },
      {
        name: 'useRepoBindings',
        useHook: () => useRepoBindings(),
        baseKey: trpc.agentProfiles.listRepoBindings.queryKey({ organizationId: undefined }),
      },
    ];
  }

  it.each(profileQueryCases())(
    '$name keys its cache entry by viewer identity and stays enabled for an authenticated viewer',
    testCase => {
      const { queryKey, enabled } = renderProfileQuery(
        testCase.useHook,
        activeStatus({ identityReset: 3 })
      );

      expect(enabled).toBe(true);
      expect(queryKey).toEqual([...testCase.baseKey, { viewer: 'viewer-id', reset: 3 }]);
    }
  );

  it.each([
    { state: 'loading', status: activeStatus({ status: 'loading' }) },
    { state: 'unauthenticated', status: activeStatus({ status: 'unauthenticated' }) },
    { state: 'not retained', status: activeStatus({ viewerRetained: false }) },
    { state: 'missing viewer', status: activeStatus({ viewerUser: undefined }) },
  ])('disables profile queries when the viewer is $state', ({ status }) => {
    const { enabled } = renderProfileQuery(() => useProfileVars(profileId), status);
    expect(enabled).toBe(false);
  });

  it.each([
    { state: 'loading', status: activeStatus({ status: 'loading' }) },
    { state: 'not retained', status: activeStatus({ viewerRetained: false }) },
    { state: 'missing viewer', status: activeStatus({ viewerUser: undefined }) },
  ])('keeps a viewer-gated profile query loading while the viewer is $state', ({ status }) => {
    const result = renderProfileQueryState(() => useProfileVars(profileId), status);
    expect(result).toMatchObject({
      isLoading: true,
      isPending: true,
      status: 'pending',
      fetchStatus: 'fetching',
    });
  });

  it('settles a viewer-gated profile query when the viewer is unauthenticated', () => {
    const result = renderProfileQueryState(
      () => useProfileVars(profileId),
      activeStatus({ status: 'unauthenticated' })
    );
    expect(result).toMatchObject({
      isLoading: false,
      isPending: true,
      status: 'pending',
      fetchStatus: 'idle',
    });
  });

  it('does not report an explicitly disabled gated profile query as loading', () => {
    const result = renderProfileQueryState(
      () => useProfileVars(profileId, { enabled: false }),
      activeStatus({ status: 'loading' })
    );
    expect(result.isLoading).toBe(false);
  });
  it('reports pending loading invariants for a cached error query under a closed viewer gate', () => {
    const trpc = trpcForKeys();
    const baseKey = trpc.agentProfiles.vars.queryKey({ profileId, organizationId: undefined });
    const scopedKey = [...baseKey, { viewer: 'viewer-id', reset: 0 }];
    const result = renderProfileQueryState(
      () => useProfileVars(profileId),
      activeStatus({ viewerRetained: false }),
      () => {
        queryClient
          .getQueryCache()
          .build(queryClient, { queryKey: scopedKey })
          .setState({
            status: 'error',
            error: new Error('previous failure'),
            data: undefined,
          });
      }
    );
    expect(result).toMatchObject({
      isLoading: true,
      isPending: true,
      status: 'pending',
      fetchStatus: 'fetching',
      isError: false,
      error: null,
      isLoadingError: false,
      isRefetchError: false,
      isSuccess: false,
      isInitialLoading: true,
      isPaused: false,
    });
  });

  it('does not mask cached data for a viewer-gated query as loading', () => {
    const trpc = trpcForKeys();
    const baseKey = trpc.agentProfiles.vars.queryKey({ profileId, organizationId: undefined });
    const result = renderProfileQueryState(
      () => useProfileVars(profileId),
      activeStatus({ status: 'loading' }),
      () => {
        queryClient.setQueryData([...baseKey, { viewer: 'viewer-id', reset: 0 }], ['cached']);
      }
    );
    expect(result).toMatchObject({ isLoading: false, data: ['cached'] });
  });

  it('retains the unscoped tRPC key outside UtsSessionProvider', () => {
    const trpc = trpcForKeys();
    const { queryKey, enabled } = renderProfileQuery(() => useProfileVars(profileId), null);

    expect(enabled).toBe(true);
    expect(queryKey).toEqual(
      trpc.agentProfiles.vars.queryKey({ profileId, organizationId: undefined })
    );
  });
});

type MutationHook =
  | ReturnType<typeof useProfileMutations>
  | ReturnType<typeof useCombinedProfileMutations>;

type Context = {
  name: string;
  organizationId: string | undefined;
  useHook: () => MutationHook;
  includeOrganizationIdInInput: boolean;
};

const contexts: Context[] = [
  {
    name: 'personal profile mutations',
    organizationId: undefined,
    useHook: () => useProfileMutations(),
    includeOrganizationIdInInput: false,
  },
  {
    name: 'organization profile mutations',
    organizationId,
    useHook: () => useProfileMutations({ organizationId }),
    includeOrganizationIdInInput: true,
  },
  {
    name: 'combined profile mutations',
    organizationId,
    useHook: () => useCombinedProfileMutations({ organizationId }),
    includeOrganizationIdInInput: true,
  },
];

type ToggleCase = {
  name: string;
  collection: 'mcpServers' | 'skills' | 'kiloCommands';
  run: (
    mutations: MutationHook,
    base: { profileId: string; organizationId?: string }
  ) => Promise<unknown>;
};

const toggleCases: ToggleCase[] = [
  {
    name: 'setMcpEnabled',
    collection: 'mcpServers',
    run: (mutations, base) =>
      mutations.setMcpEnabled.mutateAsync({
        ...base,
        mcpServerId: 'mcp-server-1',
        enabled: true,
      }),
  },
  {
    name: 'setKiloCommandEnabled',
    collection: 'kiloCommands',
    run: (mutations, base) =>
      mutations.setKiloCommandEnabled.mutateAsync({
        ...base,
        commandId: 'command-1',
        enabled: true,
      }),
  },
  {
    name: 'reorderKiloCommands',
    collection: 'kiloCommands',
    run: (mutations, base) =>
      mutations.reorderKiloCommands.mutateAsync({
        ...base,
        orderedIds: ['command-1', 'command-2'],
      }),
  },
];

describe.each(contexts)('$name', context => {
  it.each(toggleCases)(
    '$name invalidates only the profile and changed collection',
    async ({ collection, run }) => {
      const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
      const keys = captureInvalidations();
      const mutations = renderMutations(context.useHook);
      const { organizationId: profileOrgId } = context;

      await run(mutations, {
        profileId,
        ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      });

      const collectionKeys = {
        mcpServers: trpc.agentProfiles.mcpServers.queryKey({
          profileId,
          organizationId: profileOrgId,
        }),
        skills: trpc.agentProfiles.skills.queryKey({ profileId, organizationId: profileOrgId }),
        kiloCommands: trpc.agentProfiles.kiloCommands.queryKey({
          profileId,
          organizationId: profileOrgId,
        }),
      };
      const expectedKeys = [
        trpc.agentProfiles.get.queryKey({ profileId, organizationId: profileOrgId }),
        collectionKeys[collection],
      ];
      const serialize = (key: unknown) => JSON.stringify(key);

      expect(keys.map(serialize).sort()).toEqual(expectedKeys.map(serialize).sort());

      const forbiddenKeys = [
        trpc.agentProfiles.overview.queryKey({ profileId, organizationId: profileOrgId }),
        trpc.agentProfiles.list.queryKey({ organizationId: profileOrgId }),
        trpc.agentProfiles.listMetadata.queryKey({ organizationId: profileOrgId }),
        trpc.agentProfiles.listCombined.queryKey(),
        trpc.agentProfiles.listCombinedMetadata.queryKey(),
      ].map(serialize);
      for (const key of keys.map(serialize)) {
        expect(forbiddenKeys).not.toContain(key);
      }
    }
  );

  it('patches the toggled skill in both caches without invalidating queries', async () => {
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const keys = captureInvalidations();
    const { organizationId: profileOrgId } = context;
    const skillsKey = trpc.agentProfiles.skills.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const profileKey = trpc.agentProfiles.get.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const createdAt = '2026-01-01T00:00:00.000Z';
    const previousUpdatedAt = '2026-01-01T00:00:01.000Z';
    const toggledSkill: ProfileSkill = {
      id: 'skill-1',
      name: 'first',
      description: 'First skill',
      sourceType: 'custom' as const,
      sourceUrl: null,
      rawMarkdown: '# First',
      files: { 'references/notes.md': 'notes' },
      enabled: true,
      createdAt,
      updatedAt: previousUpdatedAt,
    };
    const untouchedSkill: ProfileSkill = {
      id: 'skill-2',
      name: 'second',
      description: null,
      sourceType: 'skills-sh' as const,
      sourceUrl: 'https://skills.sh/owner/repo/second',
      rawMarkdown: '',
      files: {},
      enabled: true,
      createdAt,
      updatedAt: previousUpdatedAt,
    };
    const profile: ProfileDetails = {
      id: profileId,
      name: 'Profile',
      description: null,
      isDefault: false,
      createdAt,
      updatedAt: previousUpdatedAt,
      lastUsedAt: null,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [toggledSkill, untouchedSkill],
      agents: [],
      kiloCommands: [],
      instructions: [],
    };
    queryClient.setQueryData(skillsKey, [toggledSkill, untouchedSkill]);
    queryClient.setQueryData(profileKey, profile);

    const mutations = renderMutations(context.useHook);
    await mutations.setSkillEnabled.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      skillId: 'skill-1',
      enabled: false,
    });

    expect(keys).toEqual([]);
    const cachedSkills = queryClient.getQueryData<ProfileSkill[]>(skillsKey);
    const cachedProfile = queryClient.getQueryData<ProfileDetails>(profileKey);
    expect(cachedSkills?.[0]).toEqual({
      ...toggledSkill,
      enabled: false,
      updatedAt: expect.any(String),
    });
    expect(cachedSkills?.[1]).toEqual(untouchedSkill);
    expect(cachedProfile?.skills[0]).toEqual(cachedSkills?.[0]);
    expect(cachedProfile?.skills[1]).toEqual(untouchedSkill);
    expect(cachedProfile?.skills[0]?.updatedAt).toBe(cachedSkills?.[0]?.updatedAt);
    expect(cachedProfile?.skills[0]?.updatedAt).not.toBe(previousUpdatedAt);
    expect(new Date(cachedSkills?.[0]?.updatedAt ?? '').toISOString()).toBe(
      cachedSkills?.[0]?.updatedAt
    );
    expect(cachedProfile).toMatchObject({
      id: profileId,
      name: 'Profile',
      createdAt,
      updatedAt: previousUpdatedAt,
    });
  });

  it('keeps overview and list invalidation for collection count changes', async () => {
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const keys = captureInvalidations();
    const mutations = renderMutations(context.useHook);
    const { organizationId: profileOrgId } = context;

    await mutations.createMcp.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      server: {
        type: 'remote',
        name: 'server',
        config: { url: 'https://example.com/mcp' },
      },
    });

    const serialized = keys.map(key => JSON.stringify(key));
    expect(serialized).toContain(
      JSON.stringify(
        trpc.agentProfiles.overview.queryKey({ profileId, organizationId: profileOrgId })
      )
    );
    expect(serialized).toContain(
      JSON.stringify(trpc.agentProfiles.list.queryKey({ organizationId: profileOrgId }))
    );
    expect(serialized).toContain(
      JSON.stringify(trpc.agentProfiles.listMetadata.queryKey({ organizationId: profileOrgId }))
    );
  });
});
