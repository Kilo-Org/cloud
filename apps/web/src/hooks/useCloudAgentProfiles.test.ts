import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createTRPCClient, TRPCClientError, type TRPCClient } from '@trpc/client';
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

function createMutationClient(resolveData: (input: Record<string, any>) => unknown) {
  const calls: Array<{ path: string; input: Record<string, any> }> = [];
  const client = createTRPCClient<RootRouter>({
    links: [
      () => opts =>
        observable(observer => {
          const path = opts.op.path;
          const input = opts.op.input as Record<string, any>;
          calls.push({ path, input });
          const data = resolveData(input);
          if (data instanceof Error) {
            observer.error(new TRPCClientError<RootRouter>(data.message));
            return;
          }
          observer.next({ result: { data } });
          observer.complete();
        }),
    ],
  });
  return { client, calls };
}

function profileSkill(overrides: Partial<ProfileSkill>): ProfileSkill {
  return {
    id: 'skill-1',
    name: 'skill',
    description: null,
    sourceType: 'custom',
    sourceUrl: null,
    rawMarkdown: '# skill',
    files: {},
    enabled: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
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

  it('patches skill enabled toggles in place without invalidating', async () => {
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const keys = captureInvalidations();
    const mutations = renderMutations(context.useHook);
    const { organizationId: profileOrgId } = context;
    const skillsKey = trpc.agentProfiles.skills.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const profileKey = trpc.agentProfiles.get.queryKey({
      profileId,
      organizationId: profileOrgId,
    });
    const first = profileSkill({ id: 'skill-1', name: 'first', enabled: true });
    const second = profileSkill({ id: 'skill-2', name: 'second', enabled: true });
    const cachedSkills = [first, second];
    const cachedProfile = {
      id: profileId,
      name: 'profile',
      skills: cachedSkills,
    } as unknown as ProfileDetails;
    queryClient.setQueryData(skillsKey, cachedSkills);
    queryClient.setQueryData(profileKey, cachedProfile);

    await mutations.setSkillEnabled.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      skillId: 'skill-2',
      enabled: false,
    });

    expect(keys).toEqual([]);
    const patchedSkills = queryClient.getQueryData<ProfileSkill[]>(skillsKey);
    expect(patchedSkills).not.toBe(cachedSkills);
    expect(patchedSkills?.[0]).toBe(first);
    expect(patchedSkills?.[1]).not.toBe(second);
    expect(patchedSkills?.[1]).toMatchObject({
      id: 'skill-2',
      name: 'second',
      enabled: false,
    });
    const patchedProfile = queryClient.getQueryData<ProfileDetails>(profileKey);
    expect(patchedProfile).not.toBe(cachedProfile);
    expect(patchedProfile?.skills[0]).toBe(first);
    expect(patchedProfile?.skills[1]).toMatchObject({
      id: 'skill-2',
      name: 'second',
      enabled: false,
    });

    await expect(
      mutations.setSkillEnabled.mutateAsync({
        profileId: 'missing-profile',
        ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
        skillId: 'missing-skill',
        enabled: false,
      })
    ).resolves.toEqual({ success: true });
    expect(keys).toEqual([]);
  });

  it('invalidates the skills collection once for a multi-skill batch', async () => {
    const batchClient = createMutationClient(input => ({ id: `id-${input.name}` }));
    trpcClient = batchClient.client;
    const trpc = createTRPCOptionsProxy<RootRouter>({ client: trpcClient, queryClient });
    const keys = captureInvalidations();
    const mutations = renderMutations(context.useHook);
    const { organizationId: profileOrgId } = context;

    const result = await mutations.createCustomSkills.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      skills: [
        { name: 'alpha', rawMarkdown: '# alpha' },
        { name: 'beta', rawMarkdown: '# beta' },
        { name: 'gamma', rawMarkdown: '# gamma' },
      ],
    });

    expect(batchClient.calls.map(call => call.path)).toEqual([
      'agentProfiles.createCustomSkill',
      'agentProfiles.createCustomSkill',
      'agentProfiles.createCustomSkill',
    ]);
    expect(result).toEqual({
      saved: true,
      results: [
        { ok: true, id: 'id-alpha', name: 'alpha' },
        { ok: true, id: 'id-beta', name: 'beta' },
        { ok: true, id: 'id-gamma', name: 'gamma' },
      ],
    });
    const serialized = keys.map(key => JSON.stringify(key));
    const countInvalidations = (key: unknown) =>
      serialized.filter(candidate => candidate === JSON.stringify(key)).length;
    expect(
      countInvalidations(
        trpc.agentProfiles.skills.queryKey({ profileId, organizationId: profileOrgId })
      )
    ).toBe(1);
    expect(
      countInvalidations(
        trpc.agentProfiles.get.queryKey({ profileId, organizationId: profileOrgId })
      )
    ).toBe(1);
  });

  it('skips invalidation when every custom skill create fails', async () => {
    const batchClient = createMutationClient(() => new Error('create failed'));
    trpcClient = batchClient.client;
    const keys = captureInvalidations();
    const mutations = renderMutations(context.useHook);

    const result = await mutations.createCustomSkills.mutateAsync({
      profileId,
      ...(context.includeOrganizationIdInInput ? { organizationId } : {}),
      skills: [
        { name: 'alpha', rawMarkdown: '# alpha' },
        { name: 'beta', rawMarkdown: '# beta' },
      ],
    });

    expect(batchClient.calls).toHaveLength(2);
    expect(result).toEqual({
      saved: false,
      results: [
        { ok: false, name: 'alpha', error: 'create failed' },
        { ok: false, name: 'beta', error: 'create failed' },
      ],
    });
    expect(keys).toEqual([]);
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
