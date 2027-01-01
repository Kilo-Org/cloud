import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCClient } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import type { RootRouter } from '@/routers/root-router';
import { TRPCProvider } from '@/lib/trpc/utils';
import { useCombinedProfileMutations, useProfileMutations } from './useCloudAgentProfiles';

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

const timestamp = '2026-01-01T00:00:00.000Z';

function makeSkill(id: string, name: string, enabled: boolean) {
  return {
    id,
    name,
    description: `${name} description`,
    sourceType: 'custom' as const,
    sourceUrl: null,
    rawMarkdown: `# ${name}`,
    files: { 'notes.md': `notes for ${name}` },
    enabled,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function makeProfile(skills: ReturnType<typeof makeSkill>[]) {
  return {
    id: profileId,
    name: 'Default',
    description: 'description',
    isDefault: true,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastUsedAt: null,
    vars: [],
    commands: [],
    mcpServers: [],
    skills,
    agents: [],
    kiloCommands: [],
    instructions: [],
  };
}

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

  it('patches the toggled skill and its updatedAt in cached skills and profile data without invalidating', async () => {
    const updatedAt = '2026-01-01T00:00:01.000Z';
    jest.spyOn(Date.prototype, 'toISOString').mockReturnValue(updatedAt);
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const keys = captureInvalidations();
    const mutations = renderMutations(context.useHook);
    const { organizationId: profileOrgId } = context;
    const firstSkill = makeSkill('skill-1', 'first', true);
    const secondSkill = makeSkill('skill-2', 'second', true);
    const profile = makeProfile([firstSkill, secondSkill]);
    const skillsKey = trpc.agentProfiles.skills.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const profileKey = trpc.agentProfiles.get.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    queryClient.setQueryData(skillsKey, [firstSkill, secondSkill]);
    queryClient.setQueryData(profileKey, profile);

    await mutations.setSkillEnabled.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      skillId: 'skill-1',
      enabled: false,
    });

    expect(keys).toEqual([]);
    const cachedSkills = queryClient.getQueryData<ReturnType<typeof makeSkill>[]>(skillsKey);
    expect(cachedSkills).toEqual([{ ...firstSkill, enabled: false, updatedAt }, secondSkill]);
    expect(cachedSkills?.[0]).toMatchObject({
      rawMarkdown: firstSkill.rawMarkdown,
      files: firstSkill.files,
      name: firstSkill.name,
      description: firstSkill.description,
      updatedAt,
    });
    expect(cachedSkills?.[1]).toBe(secondSkill);

    const cachedProfile = queryClient.getQueryData<ReturnType<typeof makeProfile>>(profileKey);
    expect(cachedProfile).toEqual({
      ...profile,
      skills: [{ ...firstSkill, enabled: false, updatedAt }, secondSkill],
    });
    expect(cachedProfile?.skills[1]).toBe(secondSkill);
  });

  it('leaves cached skills and profile data unchanged when toggling fails', async () => {
    trpcClient = createTRPCClient<RootRouter>({
      links: [
        () => () =>
          observable(observer => {
            observer.error(new TRPCClientError<RootRouter>('toggle failed'));
          }),
      ],
    });
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    captureInvalidations();
    const mutations = renderMutations(context.useHook);
    const { organizationId: profileOrgId } = context;
    const firstSkill = makeSkill('skill-1', 'first', true);
    const secondSkill = makeSkill('skill-2', 'second', false);
    const profile = makeProfile([firstSkill, secondSkill]);
    const skillsKey = trpc.agentProfiles.skills.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const profileKey = trpc.agentProfiles.get.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    queryClient.setQueryData(skillsKey, [firstSkill, secondSkill]);
    queryClient.setQueryData(profileKey, profile);

    await expect(
      mutations.setSkillEnabled.mutateAsync({
        profileId,
        ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
        skillId: 'skill-1',
        enabled: false,
      })
    ).rejects.toThrow('toggle failed');

    expect(queryClient.getQueryData(skillsKey)).toEqual([firstSkill, secondSkill]);
    expect(queryClient.getQueryData(profileKey)).toEqual(profile);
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
