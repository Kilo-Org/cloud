import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import {
  useCombinedProfileMutations,
  useProfileMutations,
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
