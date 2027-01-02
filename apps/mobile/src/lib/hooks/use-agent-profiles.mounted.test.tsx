/* eslint-disable max-lines -- mounted hook integration; the read, mutation, and optimistic contracts exceed the default line limit */
import { createElement, Fragment } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as z from 'zod';

import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';
import {
  useAgentProfileInstruction,
  useAgentProfileInstructionsMetadata,
  useAgentProfileList,
  useAgentProfileMetadataList,
  useAgentProfileMutations,
  useAgentProfileVars,
} from '@/lib/hooks/use-agent-profiles';
import { useAgentProfileInstructionMutations } from '@/lib/hooks/use-agent-profile-instruction-mutations';
import { useAgentProfileSectionMutations } from '@/lib/hooks/use-agent-profile-section-mutations';

// ── Hoisted mocks ──────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  queries: {
    list: vi.fn(),
    listMetadata: vi.fn(),
    listCombined: vi.fn(),
    get: vi.fn(),
    overview: vi.fn(),
    agents: vi.fn(),
    vars: vi.fn(),
    commands: vi.fn(),
    mcpServers: vi.fn(),
    skills: vi.fn(),
    kiloCommands: vi.fn(),
    instructions: vi.fn(),
    instructionsMetadata: vi.fn(),
    instruction: vi.fn(),
    listRepoBindings: vi.fn(),
  },
  queryInputs: {
    list: undefined as unknown,
    listMetadata: undefined as unknown,
    listCombined: undefined as unknown,
    get: undefined as unknown,
    overview: undefined as unknown,
    agents: undefined as unknown,
    vars: undefined as unknown,
    commands: undefined as unknown,
    mcpServers: undefined as unknown,
    skills: undefined as unknown,
    kiloCommands: undefined as unknown,
    instructions: undefined as unknown,
    instructionsMetadata: undefined as unknown,
    instruction: undefined as unknown,
    listRepoBindings: undefined as unknown,
  },
  mutations: {
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    setAsDefault: vi.fn(),
    clearDefault: vi.fn(),
    setVar: vi.fn(),
    deleteVar: vi.fn(),
    setCommands: vi.fn(),
    createCustomSkill: vi.fn(),
    updateSkill: vi.fn(),
    deleteSkill: vi.fn(),
    setSkillEnabled: vi.fn(),
    setMcpEnabled: vi.fn(),
    setKiloCommandEnabled: vi.fn(),
    reorderKiloCommands: vi.fn(),
    createMcp: vi.fn(),
    updateMcp: vi.fn(),
    deleteMcp: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    createKiloCommand: vi.fn(),
    updateKiloCommand: vi.fn(),
    deleteKiloCommand: vi.fn(),
    createInstruction: vi.fn(),
    updateInstruction: vi.fn(),
    deleteInstruction: vi.fn(),
    setInstructionEnabled: vi.fn(),
  },
  toastError: vi.fn(),
  announceForAccessibility: vi.fn(),
}));

vi.mock('@/lib/trpc', () => {
  function queryProcedure(name: keyof typeof mocks.queries, path: string) {
    return {
      pathFilter: () => ({ queryKey: ['agentProfiles', path] }),
      queryKey: (input: unknown) => ['agentProfiles', path, input],
      queryFilter: (input: unknown) => ({ queryKey: ['agentProfiles', path, input] }),
      queryOptions: (input: unknown) => {
        mocks.queryInputs[name] = input;
        return {
          queryKey: ['agentProfiles', path, input],
          queryFn: () => mocks.queries[name](),
        };
      },
    };
  }
  function mutationProcedure(name: keyof typeof mocks.mutations, path: string) {
    return {
      pathFilter: () => ({ queryKey: ['agentProfiles', path] }),
      mutationOptions: (options: Record<string, unknown>) => ({
        ...options,
        mutationKey: ['agentProfiles', path],
        mutationFn: (input: unknown) => mocks.mutations[name](input),
      }),
    };
  }
  const trpc = {
    agentProfiles: {
      pathFilter: () => ({ queryKey: ['agentProfiles'] }),
      list: queryProcedure('list', 'list'),
      listMetadata: queryProcedure('listMetadata', 'listMetadata'),
      listCombined: queryProcedure('listCombined', 'listCombined'),
      get: queryProcedure('get', 'get'),
      overview: queryProcedure('overview', 'overview'),
      agents: queryProcedure('agents', 'agents'),
      vars: queryProcedure('vars', 'vars'),
      commands: queryProcedure('commands', 'commands'),
      mcpServers: queryProcedure('mcpServers', 'mcpServers'),
      skills: queryProcedure('skills', 'skills'),
      kiloCommands: queryProcedure('kiloCommands', 'kiloCommands'),
      instructions: queryProcedure('instructions', 'instructions'),
      instructionsMetadata: queryProcedure('instructionsMetadata', 'instructionsMetadata'),
      instruction: queryProcedure('instruction', 'instruction'),
      listRepoBindings: queryProcedure('listRepoBindings', 'listRepoBindings'),
      create: mutationProcedure('create', 'create'),
      update: mutationProcedure('update', 'update'),
      delete: mutationProcedure('delete', 'delete'),
      setAsDefault: mutationProcedure('setAsDefault', 'setAsDefault'),
      clearDefault: mutationProcedure('clearDefault', 'clearDefault'),
      setVar: mutationProcedure('setVar', 'setVar'),
      deleteVar: mutationProcedure('deleteVar', 'deleteVar'),
      setCommands: mutationProcedure('setCommands', 'setCommands'),
      createCustomSkill: mutationProcedure('createCustomSkill', 'createCustomSkill'),
      updateSkill: mutationProcedure('updateSkill', 'updateSkill'),
      deleteSkill: mutationProcedure('deleteSkill', 'deleteSkill'),
      setSkillEnabled: mutationProcedure('setSkillEnabled', 'setSkillEnabled'),
      setMcpEnabled: mutationProcedure('setMcpEnabled', 'setMcpEnabled'),
      setKiloCommandEnabled: mutationProcedure('setKiloCommandEnabled', 'setKiloCommandEnabled'),
      reorderKiloCommands: mutationProcedure('reorderKiloCommands', 'reorderKiloCommands'),
      createMcp: mutationProcedure('createMcp', 'createMcp'),
      updateMcp: mutationProcedure('updateMcp', 'updateMcp'),
      deleteMcp: mutationProcedure('deleteMcp', 'deleteMcp'),
      createAgent: mutationProcedure('createAgent', 'createAgent'),
      updateAgent: mutationProcedure('updateAgent', 'updateAgent'),
      deleteAgent: mutationProcedure('deleteAgent', 'deleteAgent'),
      createKiloCommand: mutationProcedure('createKiloCommand', 'createKiloCommand'),
      updateKiloCommand: mutationProcedure('updateKiloCommand', 'updateKiloCommand'),
      deleteKiloCommand: mutationProcedure('deleteKiloCommand', 'deleteKiloCommand'),
      createInstruction: mutationProcedure('createInstruction', 'createInstruction'),
      updateInstruction: mutationProcedure('updateInstruction', 'updateInstruction'),
      deleteInstruction: mutationProcedure('deleteInstruction', 'deleteInstruction'),
      setInstructionEnabled: mutationProcedure('setInstructionEnabled', 'setInstructionEnabled'),
    },
  };
  return { useTRPC: () => trpc };
});

vi.mock('sonner-native', () => ({ toast: { error: mocks.toastError } }));

// The toast adapter announces through `react-native`'s AccessibilityInfo,
// which this harness does not build.
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: mocks.announceForAccessibility,
    sendAccessibilityEvent: vi.fn(),
  },
}));

// ── Helpers ────────────────────────────────────────────────────────────────

type ProfileListRow = { id: string; isDefault: boolean };

function summary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'profile-1',
    name: 'Profile',
    description: null,
    isDefault: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    varCount: 0,
    commandCount: 0,
    mcpServerCount: 0,
    skillCount: 0,
    agentCount: 0,
    kiloCommandCount: 0,
    ...overrides,
  };
}

type ListResult = ReturnType<typeof useAgentProfileList>;
type MetadataListResult = ReturnType<typeof useAgentProfileMetadataList>;
type MutationsResult = ReturnType<typeof useAgentProfileMutations>;

function ListProbe({
  holder,
  organizationId,
  enabled,
}: {
  holder: { current: ListResult | null };
  organizationId?: string;
  enabled?: boolean;
}) {
  holder.current = useAgentProfileList(organizationId, enabled === undefined ? {} : { enabled });
  return null;
}

function MetadataListProbe({
  holder,
  organizationId,
  enabled,
}: {
  holder: { current: MetadataListResult | null };
  organizationId?: string;
  enabled?: boolean;
}) {
  holder.current = useAgentProfileMetadataList(organizationId, enabled);
  return null;
}

function MutationsProbe({
  holder,
  organizationId,
}: {
  holder: { current: MutationsResult | null };
  organizationId?: string;
}) {
  holder.current = useAgentProfileMutations(organizationId);
  return null;
}

function ProfileProbe({
  holder,
  profileId,
  organizationId,
}: {
  holder: { current: ReturnType<typeof useAgentProfileVars> | null };
  profileId: string;
  organizationId?: string;
}) {
  holder.current = useAgentProfileVars(profileId, organizationId);
  return null;
}

type InstructionMetadataResult = ReturnType<typeof useAgentProfileInstructionsMetadata>;
type InstructionDetailResult = ReturnType<typeof useAgentProfileInstruction>;

function InstructionMetadataProbe({
  holder,
  profileId,
  organizationId,
}: {
  holder: { current: InstructionMetadataResult | null };
  profileId: string;
  organizationId?: string;
}) {
  holder.current = useAgentProfileInstructionsMetadata(profileId, organizationId);
  return null;
}

function InstructionDetailProbe({
  holder,
  profileId,
  instructionId,
  organizationId,
}: {
  holder: { current: InstructionDetailResult | null };
  profileId: string;
  instructionId: string | null;
  organizationId?: string;
}) {
  holder.current = useAgentProfileInstruction(profileId, instructionId, organizationId);
  return null;
}

function current<T>(holder: { current: T | null }): T {
  const result = holder.current;
  if (!result) {
    throw new Error('probe did not render');
  }
  return result;
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('useAgentProfileList', () => {
  beforeEach(() => {
    mocks.queries.list.mockReset().mockResolvedValue([]);
    mocks.queries.listCombined.mockReset().mockResolvedValue({
      orgProfiles: [],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
    mocks.queries.get.mockReset().mockResolvedValue({});
    mocks.queryInputs.list = undefined;
    mocks.queryInputs.listCombined = undefined;
    mocks.queryInputs.get = undefined;
  });

  it('personal context reads list and exposes personalProfiles with the personal default', async () => {
    mocks.queries.list.mockResolvedValue([
      summary({ id: 'personal-1', isDefault: false }),
      summary({ id: 'personal-2', isDefault: true }),
    ]);

    const holder: { current: ListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(ListProbe, { holder }));

    await waitFor(() => current(holder).personalProfiles.length === 2);

    expect(current(holder).personalProfiles.map((profile: { id: string }) => profile.id)).toEqual([
      'personal-1',
      'personal-2',
    ]);
    expect(current(holder).orgProfiles).toEqual([]);
    expect(current(holder).effectiveDefaultId).toBe('personal-2');
    expect(current(holder).isError).toBe(false);
    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    unmount();
  });

  it('defers both list queries while disabled and fetches once enabled', async () => {
    mocks.queries.list.mockResolvedValue([summary({ id: 'personal-1', isDefault: true })]);

    const holder: { current: ListResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(ListProbe, { holder, enabled: false })
    );

    expect(mocks.queries.list).not.toHaveBeenCalled();
    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    expect(current(holder).isLoading).toBe(true);

    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ListProbe, { holder, enabled: true })
        )
      );
      await Promise.resolve();
    });

    await waitFor(() => current(holder).personalProfiles.length === 1);
    expect(mocks.queries.list).toHaveBeenCalledTimes(1);
    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    unmount();
  });

  it('org context defers listCombined while disabled', async () => {
    const holder: { current: ListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(ListProbe, { holder, organizationId: 'org-1', enabled: false })
    );

    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    expect(mocks.queries.list).not.toHaveBeenCalled();
    unmount();
  });

  it('org context reads listCombined and surfaces effectiveDefaultId', async () => {
    mocks.queries.listCombined.mockResolvedValue({
      orgProfiles: [summary({ id: 'org-1', ownerType: 'organization' })],
      personalProfiles: [summary({ id: 'personal-1', ownerType: 'user', isDefault: true })],
      effectiveDefaultId: 'personal-1',
    });

    const holder: { current: ListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(ListProbe, { holder, organizationId: 'org-1' })
    );

    await waitFor(() => current(holder).effectiveDefaultId === 'personal-1');

    expect(current(holder).orgProfiles.map((profile: { id: string }) => profile.id)).toEqual([
      'org-1',
    ]);
    expect(current(holder).personalProfiles.map((profile: { id: string }) => profile.id)).toEqual([
      'personal-1',
    ]);
    expect(mocks.queries.list).not.toHaveBeenCalled();
    unmount();
  });

  it('starts empty on an organization switch instead of keeping the prior rows', async () => {
    type Combined = {
      orgProfiles: Record<string, unknown>[];
      personalProfiles: Record<string, unknown>[];
      effectiveDefaultId: string | null;
    };
    const first = Promise.withResolvers<Combined>();
    const second = Promise.withResolvers<Combined>();
    mocks.queries.listCombined
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const holder: { current: ListResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(ListProbe, { holder, organizationId: 'org-1' })
    );

    first.resolve({
      orgProfiles: [summary({ id: 'org-1', ownerType: 'organization' })],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
    await waitFor(() => current(holder).orgProfiles.length === 1);

    // Switch context while the new organization's read is still pending. The
    // previous organization's rows must not render under the new scope.
    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ListProbe, { holder, organizationId: 'org-2' })
        )
      );
      await Promise.resolve();
    });

    expect(current(holder).orgProfiles).toEqual([]);
    expect(current(holder).isLoading).toBe(true);

    second.resolve({
      orgProfiles: [summary({ id: 'org-2', ownerType: 'organization' })],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
    await waitFor(
      () =>
        current(holder)
          .orgProfiles.map((profile: { id: string }) => profile.id)
          .join(',') === 'org-2'
    );
    unmount();
  });
});

describe('useAgentProfileMetadataList', () => {
  beforeEach(() => {
    mocks.queries.listMetadata.mockReset().mockResolvedValue([]);
    mocks.queries.list.mockReset().mockResolvedValue([]);
    mocks.queries.listCombined.mockReset().mockResolvedValue({
      orgProfiles: [],
      personalProfiles: [],
      effectiveDefaultId: null,
    });
    mocks.queryInputs.listMetadata = undefined;
    mocks.queryInputs.list = undefined;
    mocks.queryInputs.listCombined = undefined;
  });

  it('stays idle while disabled and reports not loading', async () => {
    const holder: { current: MetadataListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(MetadataListProbe, { holder, enabled: false })
    );

    expect(current(holder).profiles).toEqual([]);
    expect(current(holder).isLoading).toBe(false);
    expect(mocks.queries.listMetadata).not.toHaveBeenCalled();
    expect(mocks.queryInputs.listMetadata).toEqual({});
    unmount();
  });

  it('personal context reads listMetadata with an empty input when enabled', async () => {
    mocks.queries.listMetadata.mockResolvedValue([summary({ id: 'personal-1', isDefault: true })]);

    const holder: { current: MetadataListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(MetadataListProbe, { holder, enabled: true })
    );

    await waitFor(() => current(holder).profiles.length === 1);
    expect(mocks.queryInputs.listMetadata).toEqual({});
    expect(current(holder).profiles.map((profile: { id: string }) => profile.id)).toEqual([
      'personal-1',
    ]);
    expect(mocks.queries.list).not.toHaveBeenCalled();
    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    unmount();
  });

  it('organization context reads listMetadata scoped to the organization', async () => {
    mocks.queries.listMetadata.mockResolvedValue([
      summary({ id: 'org-1-profile', isDefault: true }),
    ]);

    const holder: { current: MetadataListResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(MetadataListProbe, { holder, organizationId: 'org-1', enabled: true })
    );

    await waitFor(() => current(holder).profiles.length === 1);
    expect(mocks.queryInputs.listMetadata).toEqual({ organizationId: 'org-1' });
    expect(mocks.queries.list).not.toHaveBeenCalled();
    expect(mocks.queries.listCombined).not.toHaveBeenCalled();
    unmount();
  });

  it('drops the previous organization rows while the new scope is pending', async () => {
    const first = Promise.withResolvers<Record<string, unknown>[]>();
    const second = Promise.withResolvers<Record<string, unknown>[]>();
    mocks.queries.listMetadata
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const holder: { current: MetadataListResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(MetadataListProbe, { holder, organizationId: 'org-1', enabled: true })
    );

    first.resolve([summary({ id: 'org-1-profile' })]);
    await waitFor(() => current(holder).profiles.length === 1);

    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(MetadataListProbe, { holder, organizationId: 'org-2', enabled: true })
        )
      );
      await Promise.resolve();
    });

    expect(current(holder).profiles).toEqual([]);
    expect(mocks.queryInputs.listMetadata).toEqual({ organizationId: 'org-2' });

    second.resolve([summary({ id: 'org-2-profile' })]);
    await waitFor(
      () =>
        current(holder)
          .profiles.map((profile: { id: string }) => profile.id)
          .join(',') === 'org-2-profile'
    );
    unmount();
  });
});

describe('useAgentProfileInstructionsMetadata', () => {
  it('reads the metadata procedure without requesting full instruction content', async () => {
    mocks.queries.instructionsMetadata.mockResolvedValue([
      {
        id: 'inst-1',
        name: 'rules',
        enabled: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ]);

    const holder: { current: InstructionMetadataResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMetadataProbe, {
        holder,
        profileId: 'profile-1',
        organizationId: 'org-1',
      })
    );

    await waitFor(() => current(holder).data !== undefined);
    expect(mocks.queryInputs.instructionsMetadata).toEqual({
      profileId: 'profile-1',
      organizationId: 'org-1',
    });
    expect(mocks.queries.instructions).not.toHaveBeenCalled();
    expect(mocks.queries.instruction).not.toHaveBeenCalled();
    unmount();
  });
});

describe('useAgentProfileInstruction', () => {
  it('stays idle when no instruction is selected and reads the selected one otherwise', async () => {
    mocks.queries.instruction.mockResolvedValue({
      id: 'inst-1',
      name: 'rules',
      content: '# Rules',
      enabled: true,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const holder: { current: InstructionDetailResult | null } = { current: null };
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(InstructionDetailProbe, {
        holder,
        profileId: 'profile-1',
        instructionId: null,
        organizationId: 'org-1',
      })
    );

    expect(mocks.queries.instruction).not.toHaveBeenCalled();
    expect(mocks.queryInputs.instruction).toEqual({
      profileId: 'profile-1',
      instructionId: '',
      organizationId: 'org-1',
    });

    await act(async () => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(InstructionDetailProbe, {
            holder,
            profileId: 'profile-1',
            instructionId: 'inst-1',
            organizationId: 'org-1',
          })
        )
      );
      await Promise.resolve();
    });

    await waitFor(() => current(holder).data !== undefined);
    expect(mocks.queryInputs.instruction).toEqual({
      profileId: 'profile-1',
      instructionId: 'inst-1',
      organizationId: 'org-1',
    });
    unmount();
  });
});

describe('useAgentProfileVars', () => {
  it('reads the vars procedure with the profile id and the organization context', async () => {
    mocks.queries.vars.mockResolvedValue([{ key: 'API_BASE', value: 'x', isSecret: false }]);

    const holder: { current: ReturnType<typeof useAgentProfileVars> | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(ProfileProbe, { holder, profileId: 'profile-1', organizationId: 'org-1' })
    );

    await waitFor(() => current(holder).data !== undefined);
    expect(mocks.queryInputs.vars).toEqual({ profileId: 'profile-1', organizationId: 'org-1' });
    unmount();
  });
});

describe('useAgentProfileMutations', () => {
  beforeEach(() => {
    for (const mutation of Object.values(mocks.mutations)) {
      mutation.mockReset().mockResolvedValue({ success: true });
    }
    mocks.toastError.mockReset();
  });

  it('passes organizationId to the procedure and invalidates only its scoped reads', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).setVar.mutateAsync({
        profileId: 'profile-1',
        key: 'API_KEY',
        value: 'secret-value',
        isSecret: false,
      });
    });

    expect(mocks.mutations.setVar).toHaveBeenCalledTimes(1);
    expect(mocks.mutations.setVar).toHaveBeenCalledWith({
      profileId: 'profile-1',
      organizationId: 'org-1',
      key: 'API_KEY',
      value: 'secret-value',
      isSecret: false,
    });
    await waitFor(() => invalidateSpy.mock.calls.length === 5);
    const invalidatedKeys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(invalidatedKeys).toEqual(
      expect.arrayContaining([
        ['agentProfiles', 'vars', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'overview', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'list', { organizationId: 'org-1' }],
        ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ])
    );
    expect(invalidatedKeys).not.toContainEqual(['agentProfiles']);
    unmount();
  });

  /**
   * The delete path invalidates the scoped lists, repo bindings, and only the
   * omitted-`profileId` agents queries whose server-resolved default may have
   * changed. It never invalidates a per-profile read, including the deleted
   * profile's explicit-profile agents query: the deleted profile's screens
   * stay mounted until navigation ends, and their only possible answer is
   * NOT_FOUND. Parsed with zod because the spy's arguments are untyped.
   */
  it('delete invalidates scoped lists, bindings, and default agents reads, not per-profile reads', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder })
    );
    const agentKey = (input: Record<string, unknown>) => ['agentProfiles', 'agents', input];
    const nestedAgentKey = (input: Record<string, unknown>) => [
      'agentProfiles',
      'agents',
      { input, type: 'query' },
    ];
    const defaultPersonalKey = agentKey({ organizationId: undefined });
    const defaultOrgKey = agentKey({ organizationId: 'org-1', includePersonal: true });
    const deletedProfileKey = agentKey({ profileId: 'profile-1', organizationId: undefined });
    const otherProfileKey = agentKey({ profileId: 'profile-2', organizationId: undefined });
    const nestedDefaultKey = nestedAgentKey({ organizationId: null, includePersonal: true });
    const nestedDeletedKey = nestedAgentKey({ profileId: 'profile-1', organizationId: null });
    const nestedOtherKey = nestedAgentKey({ profileId: 'profile-2', organizationId: null });
    for (const key of [
      defaultPersonalKey,
      defaultOrgKey,
      deletedProfileKey,
      otherProfileKey,
      nestedDefaultKey,
      nestedDeletedKey,
      nestedOtherKey,
    ]) {
      queryClient.setQueryData(key, []);
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const invalidateArg = z.object({
      queryKey: z.array(z.unknown()),
    });

    await act(async () => {
      await current(holder).deleteProfile.mutateAsync({ profileId: 'profile-1' });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 5);
    const keys = invalidateSpy.mock.calls.map(([arg]) => invalidateArg.parse(arg).queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: undefined }],
      ['agentProfiles', 'listCombined'],
      ['agentProfiles', 'listRepoBindings', { organizationId: undefined }],
      ['agentProfiles', 'listMetadata', { organizationId: undefined }],
      ['agentProfiles', 'agents'],
    ]);
    for (const key of keys) {
      expect([
        'get',
        'overview',
        'vars',
        'commands',
        'skills',
        'instructions',
        'mcpServers',
        'kiloCommands',
      ]).not.toContain(key[1]);
    }
    expect(queryClient.getQueryState(defaultPersonalKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(defaultOrgKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(deletedProfileKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(otherProfileKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(nestedDefaultKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(nestedDeletedKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(nestedOtherKey)?.isInvalidated).toBe(false);
    unmount();
  });

  it('scopes an organization create to that organization list and combined list', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).create.mutateAsync({ name: 'Org profile' });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 3);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ['agentProfiles', 'listMetadata', { organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('scopes a personal create to the personal list and every combined list', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).create.mutateAsync({ name: 'Personal profile' });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 3);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: undefined }],
      ['agentProfiles', 'listCombined'],
      ['agentProfiles', 'listMetadata', { organizationId: undefined }],
    ]);
    unmount();
  });

  it('scopes a create from a personal hook by its input organizationId', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).create.mutateAsync({ name: 'Org profile', organizationId: 'org-1' });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 3);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ['agentProfiles', 'listMetadata', { organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('invalidates owner summaries when create also makes the profile default', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).create.mutateAsync({ name: 'Org profile', setAsDefault: true });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 6);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ['agentProfiles', 'listMetadata', { organizationId: 'org-1' }],
      ['agentProfiles', 'overview', { organizationId: 'org-1' }],
      ['agentProfiles', 'get', { organizationId: 'org-1' }],
      ['agentProfiles', 'agents'],
    ]);
    unmount();
  });

  it('invalidates owner-scoped repo bindings when update renames a profile', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).update.mutateAsync({ profileId: 'profile-1', name: 'Renamed' });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 6);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ['agentProfiles', 'listRepoBindings', { organizationId: 'org-1' }],
      ['agentProfiles', 'overview', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'listMetadata', { organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it.each([
    {
      name: 'setAsDefault',
      mutate: (mutations: MutationsResult) =>
        mutations.setAsDefault.mutateAsync({ profileId: 'profile-1' }),
    },
    {
      name: 'clearDefault',
      mutate: (mutations: MutationsResult) =>
        mutations.clearDefault.mutateAsync({ profileId: 'profile-1' }),
    },
  ])('invalidates scoped lists and owner summaries exactly once for $name', async ({ mutate }) => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const agentKey = (input: Record<string, unknown>) => ['agentProfiles', 'agents', input];
    const defaultKey = agentKey({ organizationId: 'org-1', includePersonal: true });
    const explicitKey = agentKey({ profileId: 'profile-1', organizationId: 'org-1' });
    queryClient.setQueryData(defaultKey, []);
    queryClient.setQueryData(explicitKey, []);
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await mutate(current(holder));
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 5);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ['agentProfiles', 'overview', { organizationId: 'org-1' }],
      ['agentProfiles', 'get', { organizationId: 'org-1' }],
      ['agentProfiles', 'agents'],
    ]);
    for (const key of keys) {
      expect(key).not.toEqual(['agentProfiles']);
      expect([
        'vars',
        'commands',
        'mcpServers',
        'skills',
        'kiloCommands',
        'instructions',
      ]).not.toContain(key?.[1]);
    }
    expect(queryClient.getQueryState(defaultKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(explicitKey)?.isInvalidated).toBe(false);
    unmount();
  });

  it('updateSkill invalidates only skills and detail, not overview', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).updateSkill.mutateAsync({
        profileId: 'profile-1',
        skillId: 'skill-1',
        name: 'renamed',
      });
    });

    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'skills', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('leaves organizationId off personal-context input', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }));

    await act(async () => {
      await current(holder).create.mutateAsync({ name: 'Backend debugging' });
    });

    expect(mocks.mutations.create).toHaveBeenCalledWith({ name: 'Backend debugging' });
    unmount();
  });

  it('toasts a rejected mutation once with the server message', async () => {
    mocks.mutations.create.mockRejectedValue(new Error('Profiles are limited to 50'));

    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }));

    await act(async () => {
      await expect(current(holder).create.mutateAsync({ name: 'Too many' })).rejects.toThrow(
        'Profiles are limited to 50'
      );
    });

    await waitFor(() => mocks.toastError.mock.calls.length > 0);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith('Profiles are limited to 50', undefined);
    unmount();
  });

  it('setAsDefault applies optimistically and rolls back when the server rejects', async () => {
    let rejectMutation: ((error: Error) => void) | undefined = undefined;
    mocks.mutations.setAsDefault.mockReturnValue(
      new Promise((_resolve, reject: (error: Error) => void) => {
        rejectMutation = reject;
      })
    );

    const queryClient = createTestQueryClient();
    const listKey = ['agentProfiles', 'list', {}];
    queryClient.setQueryData(listKey, [
      summary({ id: 'personal-1', isDefault: true }),
      summary({ id: 'personal-2', isDefault: false }),
    ]);

    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }), {
      queryClient,
    });

    let pending: Promise<unknown> | undefined = undefined;
    act(() => {
      pending = current(holder).setAsDefault.mutateAsync({ profileId: 'personal-2' });
    });

    // Optimistic write is visible while the mutation is still in flight.
    await waitFor(() => {
      const data = queryClient.getQueryData<ProfileListRow[]>(listKey);
      return data?.map(profile => profile.isDefault).join(',') === 'false,true';
    });
    const optimistic = queryClient.getQueryData<ProfileListRow[]>(listKey);
    expect(optimistic?.map(profile => profile.isDefault)).toEqual([false, true]);

    await act(async () => {
      rejectMutation?.(new Error('Could not set default'));
      await pending?.catch(() => undefined);
    });

    const rolledBack = queryClient.getQueryData<ProfileListRow[]>(listKey);
    expect(rolledBack?.map(profile => profile.isDefault)).toEqual([true, false]);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    unmount();
  });

  it.each([
    {
      organizationId: 'org-1',
      clear: false,
      effective: 'personal',
      personalDefault: true,
      orgDefault: true,
    },
    {
      organizationId: 'org-1',
      clear: true,
      effective: 'personal',
      personalDefault: true,
      orgDefault: false,
    },
    {
      organizationId: undefined,
      clear: true,
      effective: 'org',
      personalDefault: false,
      orgDefault: true,
    },
    {
      organizationId: undefined,
      clear: false,
      effective: 'personal',
      personalDefault: true,
      orgDefault: true,
    },
  ])(
    'scopes optimistic defaults to their owner: $organizationId clear=$clear',
    async ({ organizationId, clear, effective, personalDefault, orgDefault }) => {
      const holder: { current: MutationsResult | null } = { current: null };
      const { queryClient, unmount } = await renderWithProviders(
        createElement(MutationsProbe, { holder, organizationId })
      );
      const personal = summary({ id: 'personal', isDefault: true, ownerType: 'user' });
      const org = summary({ id: 'org', isDefault: true, ownerType: 'organization' });
      const combinedKey = ['agentProfiles', 'listCombined', { organizationId: 'org-1' }];
      const otherKey = ['agentProfiles', 'listCombined', { organizationId: 'org-2' }];
      const combined = {
        personalProfiles: [personal],
        orgProfiles: [org],
        effectiveDefaultId: 'personal',
      };
      queryClient.setQueryData(combinedKey, combined);
      queryClient.setQueryData(otherKey, {
        ...combined,
        orgProfiles: [summary({ id: 'other', isDefault: true })],
      });
      const listKey = ['agentProfiles', 'list', { organizationId }];
      const untouchedListKey = ['agentProfiles', 'list', { organizationId: 'org-2' }];
      const detailKey = ['agentProfiles', 'get', { profileId: 'other', organizationId: 'org-2' }];
      const ownId = organizationId ? 'org' : 'personal';
      const overviewKey = ['agentProfiles', 'overview', { profileId: ownId, organizationId }];
      const siblingOverviewKey = [
        'agentProfiles',
        'overview',
        { profileId: 'sibling', organizationId },
      ];
      queryClient.setQueryData(listKey, [organizationId ? org : personal]);
      queryClient.setQueryData(untouchedListKey, [summary({ id: 'other', isDefault: true })]);
      queryClient.setQueryData(detailKey, summary({ id: 'other', isDefault: true }));
      queryClient.setQueryData(overviewKey, summary({ id: ownId, isDefault: true }));
      queryClient.setQueryData(siblingOverviewKey, summary({ id: 'sibling', isDefault: true }));
      await act(async () => {
        await (clear
          ? current(holder).clearDefault.mutateAsync({
              profileId: organizationId ? 'org' : 'personal',
            })
          : current(holder).setAsDefault.mutateAsync({
              profileId: organizationId ? 'org' : 'personal',
            }));
      });
      expect(queryClient.getQueryData(combinedKey)).toMatchObject({
        effectiveDefaultId: effective,
        personalProfiles: [{ isDefault: personalDefault }],
        orgProfiles: [{ isDefault: orgDefault }],
      });
      expect(queryClient.getQueryData(untouchedListKey)).toMatchObject([{ isDefault: true }]);
      expect(queryClient.getQueryData(detailKey)).toMatchObject({ isDefault: true });
      // The Overview renders `isDefault` from the counts read, so the toggle
      // must move there too, and only inside this owner's scope.
      expect(queryClient.getQueryData(overviewKey)).toMatchObject({ isDefault: !clear });
      expect(queryClient.getQueryData(siblingOverviewKey)).toMatchObject({ isDefault: clear });
      expect(queryClient.getQueryData(otherKey)).toMatchObject({
        orgProfiles: [{ isDefault: true }],
        personalProfiles: [{ isDefault: organizationId ? true : personalDefault }],
        effectiveDefaultId: !organizationId && clear ? 'other' : 'personal',
      });
      unmount();
    }
  );

  it('clearing a non-default leaves the same owner current default intact', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder })
    );
    const listKey = ['agentProfiles', 'list', {}];
    const profiles = [summary({ id: 'default', isDefault: true }), summary({ id: 'other' })];
    queryClient.setQueryData(listKey, profiles);
    await act(async () => {
      await current(holder).clearDefault.mutateAsync({ profileId: 'other' });
    });
    expect(queryClient.getQueryData(listKey)).toEqual(profiles);
    unmount();
  });

  it('rolls back an organization default without touching another organization cache', async () => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setAsDefault.mockReturnValueOnce(pending.promise);
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const key = ['agentProfiles', 'listCombined', { organizationId: 'org-1' }];
    const otherKey = ['agentProfiles', 'listCombined', { organizationId: 'org-2' }];
    const original = {
      personalProfiles: [],
      orgProfiles: [summary({ id: 'previous', isDefault: true }), summary({ id: 'next' })],
      effectiveDefaultId: 'previous',
    };
    queryClient.setQueryData(key, original);
    queryClient.setQueryData(otherKey, original);
    let request: Promise<unknown> | undefined = undefined;
    act(() => {
      request = current(holder).setAsDefault.mutateAsync({ profileId: 'next' });
    });
    await waitFor(() => mocks.mutations.setAsDefault.mock.calls.length > 0);
    expect(queryClient.getQueryData(key)).toMatchObject({
      orgProfiles: [{ isDefault: false }, { isDefault: true }],
      effectiveDefaultId: 'next',
    });
    const refreshed = { ...original, effectiveDefaultId: null, orgProfiles: [] };
    queryClient.setQueryData(otherKey, refreshed);
    await act(async () => {
      pending.reject(new Error('Try again'));
      await request?.catch(() => undefined);
    });
    expect(queryClient.getQueryData(key)).toEqual(original);
    expect(queryClient.getQueryData(otherKey)).toEqual(refreshed);
    expect(mocks.toastError).toHaveBeenCalledWith('Try again', undefined);
    unmount();
  });

  it('setSkillEnabled applies optimistically to the skills read', async () => {
    const queryClient = createTestQueryClient();
    const skillsKey = ['agentProfiles', 'skills', { profileId: 'profile-1' }];
    queryClient.setQueryData(skillsKey, [
      { id: 'skill-1', name: 'one', enabled: true },
      { id: 'skill-2', name: 'two', enabled: false },
    ]);

    const holder: { current: MutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(MutationsProbe, { holder }), {
      queryClient,
    });

    await act(async () => {
      await current(holder).setSkillEnabled.mutateAsync({
        profileId: 'profile-1',
        skillId: 'skill-2',
        enabled: true,
      });
    });

    const skills = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(skillsKey);
    expect(skills?.map(skill => [skill.id, skill.enabled])).toEqual([
      ['skill-1', true],
      ['skill-2', true],
    ]);
    unmount();
  });

  it('invalidates only the skills section and profile detail once for setSkillEnabled', async () => {
    const holder: { current: MutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(MutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).setSkillEnabled.mutateAsync({
        profileId: 'profile-1',
        skillId: 'skill-1',
        enabled: false,
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 2);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      ['agentProfiles', 'skills', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    unmount();
  });
});

// The refusal `ensureOrganizationAccess` throws for a role that cannot manage
// the organization's profiles.
const ROLE_DENIED = 'You do not have the required organizational role to access this feature';

type SectionMutationsResult = ReturnType<typeof useAgentProfileSectionMutations>;

function SectionMutationsProbe({
  holder,
  organizationId,
}: {
  holder: { current: SectionMutationsResult | null };
  organizationId?: string;
}) {
  holder.current = useAgentProfileSectionMutations(organizationId);
  return null;
}

describe('useAgentProfileSectionMutations', () => {
  beforeEach(() => {
    for (const mutation of Object.values(mocks.mutations)) {
      mutation.mockReset().mockResolvedValue({ success: true });
    }
    mocks.toastError.mockReset();
    mocks.announceForAccessibility.mockReset();
  });

  it('announces section mutation errors to assistive technologies', async () => {
    mocks.mutations.updateMcp.mockRejectedValue(new Error('Could not save MCP server'));
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(SectionMutationsProbe, { holder }));

    await act(async () => {
      await expect(
        current(holder).updateMcp.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-1',
          server: { name: 'docs', type: 'local', config: { command: ['npx', 'docs'] } },
        })
      ).rejects.toThrow('Could not save MCP server');
    });

    await waitFor(() => mocks.announceForAccessibility.mock.calls.length > 0);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError.mock.calls[0]?.[0]).toBe('Could not save MCP server');
    expect(mocks.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith('Could not save MCP server');
    unmount();
  });

  it('localizes organization-role denials in section mutation errors', async () => {
    mocks.mutations.setMcpEnabled.mockRejectedValue(new Error(ROLE_DENIED));
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(createElement(SectionMutationsProbe, { holder }));

    await act(async () => {
      await expect(
        current(holder).setMcpEnabled.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-1',
          enabled: false,
        })
      ).rejects.toThrow(ROLE_DENIED);
    });

    await waitFor(() => mocks.toastError.mock.calls.length > 0);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith(
      'Only organization owners and admins can change organization profiles.',
      undefined
    );
    unmount();
  });

  it.each([
    {
      name: 'setMcpEnabled',
      procedure: 'mcpServers',
      rows: [
        { id: 'mcp-1', name: 'docs', enabled: true },
        { id: 'mcp-2', name: 'search', enabled: true },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.setMcpEnabled.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-2',
          enabled: false,
        }),
      expected: [
        ['mcp-1', true],
        ['mcp-2', false],
      ],
    },
    {
      name: 'setKiloCommandEnabled',
      procedure: 'kiloCommands',
      rows: [
        { id: 'cmd-1', name: 'deploy', enabled: true, sortOrder: 0 },
        { id: 'cmd-2', name: 'review', enabled: true, sortOrder: 1 },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.setKiloCommandEnabled.mutateAsync({
          profileId: 'profile-1',
          commandId: 'cmd-2',
          enabled: false,
        }),
      expected: [
        ['cmd-1', true],
        ['cmd-2', false],
      ],
    },
    {
      name: 'reorderKiloCommands',
      procedure: 'kiloCommands',
      rows: [
        { id: 'cmd-1', enabled: true, sortOrder: 0 },
        { id: 'cmd-2', enabled: true, sortOrder: 1 },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.reorderKiloCommands.mutateAsync({
          profileId: 'profile-1',
          orderedIds: ['cmd-2', 'cmd-1'],
        }),
      expected: [
        ['cmd-2', true],
        ['cmd-1', true],
      ],
    },
  ])('$name writes the section query the screen renders', async scenario => {
    const queryClient = createTestQueryClient();
    const sectionKey = ['agentProfiles', scenario.procedure, { profileId: 'profile-1' }];
    queryClient.setQueryData(sectionKey, scenario.rows);

    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await scenario.mutate(current(holder));
    });

    const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
    expect(rows?.map(row => [row.id, row.enabled])).toEqual(scenario.expected);
    expect(invalidateSpy).not.toHaveBeenCalled();
    unmount();
  });

  it.each([
    {
      name: 'setMcpEnabled',
      mutationName: 'setMcpEnabled' as const,
      procedure: 'mcpServers',
      rows: [
        { id: 'mcp-1', name: 'docs', enabled: true },
        { id: 'mcp-2', name: 'search', enabled: true },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.setMcpEnabled.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-2',
          enabled: false,
        }),
      optimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.find(row => row.id === 'mcp-2')?.enabled === false,
    },
    {
      name: 'setKiloCommandEnabled',
      mutationName: 'setKiloCommandEnabled' as const,
      procedure: 'kiloCommands',
      rows: [
        { id: 'cmd-1', name: 'deploy', enabled: true, sortOrder: 0 },
        { id: 'cmd-2', name: 'review', enabled: true, sortOrder: 1 },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.setKiloCommandEnabled.mutateAsync({
          profileId: 'profile-1',
          commandId: 'cmd-2',
          enabled: false,
        }),
      optimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.find(row => row.id === 'cmd-2')?.enabled === false,
    },
    {
      name: 'reorderKiloCommands',
      mutationName: 'reorderKiloCommands' as const,
      procedure: 'kiloCommands',
      rows: [
        { id: 'cmd-1', enabled: true, sortOrder: 0 },
        { id: 'cmd-2', enabled: true, sortOrder: 1 },
      ],
      mutate: (mutations: SectionMutationsResult) =>
        mutations.reorderKiloCommands.mutateAsync({
          profileId: 'profile-1',
          orderedIds: ['cmd-2', 'cmd-1'],
        }),
      optimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.map(row => row.id).join(',') === 'cmd-2,cmd-1',
    },
  ])('rolls back the optimistic cache and reconciles when $name rejects', async scenario => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations[scenario.mutationName].mockReturnValueOnce(pending.promise);
    const queryClient = createTestQueryClient();
    const sectionKey = [
      'agentProfiles',
      scenario.procedure,
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(sectionKey, scenario.rows);
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let request: Promise<unknown> | undefined = undefined;
    act(() => {
      request = scenario.mutate(current(holder));
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
      return rows !== undefined && scenario.optimistic(rows);
    });

    await act(async () => {
      pending.reject(new Error('Could not update section'));
      await request?.catch(() => undefined);
    });

    expect(queryClient.getQueryData(sectionKey)).toEqual(scenario.rows);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', scenario.procedure, { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith('Could not update section', undefined);
    unmount();
  });

  it.each([
    {
      name: 'setMcpEnabled',
      mutationName: 'setMcpEnabled' as const,
      procedure: 'mcpServers',
      rows: [
        { id: 'mcp-1', name: 'docs', enabled: true },
        { id: 'mcp-2', name: 'search', enabled: true },
      ],
      first: (mutations: SectionMutationsResult) =>
        mutations.setMcpEnabled.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-2',
          enabled: false,
        }),
      second: (mutations: SectionMutationsResult) =>
        mutations.setMcpEnabled.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-2',
          enabled: true,
        }),
      firstOptimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.find(row => row.id === 'mcp-2')?.enabled === false,
      secondOptimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.find(row => row.id === 'mcp-2')?.enabled === true,
    },
    {
      name: 'reorderKiloCommands',
      mutationName: 'reorderKiloCommands' as const,
      procedure: 'kiloCommands',
      rows: [
        { id: 'cmd-1', enabled: true, sortOrder: 0 },
        { id: 'cmd-2', enabled: true, sortOrder: 1 },
      ],
      first: (mutations: SectionMutationsResult) =>
        mutations.reorderKiloCommands.mutateAsync({
          profileId: 'profile-1',
          orderedIds: ['cmd-2', 'cmd-1'],
        }),
      second: (mutations: SectionMutationsResult) =>
        mutations.reorderKiloCommands.mutateAsync({
          profileId: 'profile-1',
          orderedIds: ['cmd-1', 'cmd-2'],
        }),
      firstOptimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.map(row => row.id).join(',') === 'cmd-2,cmd-1',
      secondOptimistic: (rows: { id: string; enabled: boolean }[]) =>
        rows.map(row => row.id).join(',') === 'cmd-1,cmd-2',
    },
  ])(
    'reconciles once when a superseded $name failure drains with the newer write',
    async scenario => {
      const first = Promise.withResolvers<{ success: boolean }>();
      const second = Promise.withResolvers<{ success: boolean }>();
      mocks.mutations[scenario.mutationName]
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise);
      const queryClient = createTestQueryClient();
      const sectionKey = [
        'agentProfiles',
        scenario.procedure,
        { profileId: 'profile-1', organizationId: 'org-1' },
      ];
      queryClient.setQueryData(sectionKey, scenario.rows);
      const holder: { current: SectionMutationsResult | null } = { current: null };
      const { unmount } = await renderWithProviders(
        createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' }),
        { queryClient }
      );
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

      let firstRequest: Promise<unknown> | undefined = undefined;
      act(() => {
        firstRequest = scenario.first(current(holder));
      });
      await waitFor(() => {
        const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
        return rows !== undefined && scenario.firstOptimistic(rows);
      });

      let secondRequest: Promise<unknown> | undefined = undefined;
      act(() => {
        secondRequest = scenario.second(current(holder));
      });
      await waitFor(() => {
        const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
        return rows !== undefined && scenario.secondOptimistic(rows);
      });

      await act(async () => {
        first.reject(new Error('Could not update section'));
        await firstRequest?.catch(() => undefined);
      });
      expect(invalidateSpy).not.toHaveBeenCalled();

      await act(async () => {
        second.resolve({ success: true });
        await secondRequest;
      });
      expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
        ['agentProfiles', scenario.procedure, { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
      ]);
      unmount();
    }
  );

  it('shares a dirty failure burst across mounted hook instances', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setMcpEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const sectionKey = [
      'agentProfiles',
      'mcpServers',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(sectionKey, [
      { id: 'mcp-1', name: 'docs', enabled: true },
      { id: 'mcp-2', name: 'search', enabled: true },
    ]);
    const firstHolder: { current: SectionMutationsResult | null } = { current: null };
    const secondHolder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(
        Fragment,
        null,
        createElement(SectionMutationsProbe, { holder: firstHolder, organizationId: 'org-1' }),
        createElement(SectionMutationsProbe, { holder: secondHolder, organizationId: 'org-1' })
      ),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(firstHolder).setMcpEnabled.mutateAsync({
        profileId: 'profile-1',
        mcpServerId: 'mcp-2',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
      return rows?.find(row => row.id === 'mcp-2')?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(secondHolder).setMcpEnabled.mutateAsync({
        profileId: 'profile-1',
        mcpServerId: 'mcp-2',
        enabled: true,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(sectionKey);
      return rows?.find(row => row.id === 'mcp-2')?.enabled === true;
    });

    await act(async () => {
      first.reject(new Error('Could not update section'));
      await firstRequest?.catch(() => undefined);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ success: true });
      await secondRequest;
    });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'mcpServers', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('does not coalesce failure bursts across different profiles', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setKiloCommandEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const firstKey = [
      'agentProfiles',
      'kiloCommands',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const secondKey = [
      'agentProfiles',
      'kiloCommands',
      { profileId: 'profile-2', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(firstKey, [
      { id: 'cmd-1', name: 'deploy', enabled: true, sortOrder: 0 },
    ]);
    queryClient.setQueryData(secondKey, [
      { id: 'cmd-2', name: 'review', enabled: true, sortOrder: 0 },
    ]);
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setKiloCommandEnabled.mutateAsync({
        profileId: 'profile-1',
        commandId: 'cmd-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(firstKey);
      return rows?.[0]?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(holder).setKiloCommandEnabled.mutateAsync({
        profileId: 'profile-2',
        commandId: 'cmd-2',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(secondKey);
      return rows?.[0]?.enabled === false;
    });

    await act(async () => {
      first.reject(new Error('Could not update profile one'));
      await firstRequest?.catch(() => undefined);
    });
    expect(queryClient.getQueryData<{ enabled: boolean }[]>(firstKey)?.[0]?.enabled).toBe(true);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'kiloCommands', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);

    await act(async () => {
      second.resolve({ success: true });
      await secondRequest;
    });
    expect(queryClient.getQueryData<{ enabled: boolean }[]>(secondKey)?.[0]?.enabled).toBe(false);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'kiloCommands', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('scopes a section create to its section, summary, and organization lists', async () => {
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).createMcp.mutateAsync({
        profileId: 'profile-1',
        server: { name: 'docs', type: 'local', config: { command: ['npx', 'docs'] } },
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 5);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        ['agentProfiles', 'mcpServers', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'overview', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
        ['agentProfiles', 'list', { organizationId: 'org-1' }],
        ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
      ])
    );
    unmount();
  });

  it.each([
    {
      name: 'updateMcp',
      procedure: 'mcpServers',
      sectionInput: { profileId: 'profile-1', organizationId: 'org-1' },
      mutate: (mutations: SectionMutationsResult) =>
        mutations.updateMcp.mutateAsync({
          profileId: 'profile-1',
          mcpServerId: 'mcp-1',
          server: { name: 'docs', type: 'local', config: { command: ['npx', 'docs'] } },
        }),
    },
    {
      name: 'updateAgent',
      procedure: 'agents',
      sectionInput: 'path',
      mutate: (mutations: SectionMutationsResult) =>
        mutations.updateAgent.mutateAsync({
          profileId: 'profile-1',
          agentId: 'agent-1',
          slug: 'reviewer',
          name: 'reviewer',
          config: {},
        }),
    },
    {
      name: 'updateKiloCommand',
      procedure: 'kiloCommands',
      sectionInput: { profileId: 'profile-1', organizationId: 'org-1' },
      mutate: (mutations: SectionMutationsResult) =>
        mutations.updateKiloCommand.mutateAsync({
          profileId: 'profile-1',
          commandId: 'cmd-1',
          template: 'deploy',
        }),
    },
  ])('$name invalidates only its section and detail, not overview', async scenario => {
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await scenario.mutate(current(holder));
    });

    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys).toEqual([
      scenario.sectionInput === 'path'
        ? ['agentProfiles', scenario.procedure]
        : ['agentProfiles', scenario.procedure, scenario.sectionInput],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    expect(keys).not.toContainEqual([
      'agentProfiles',
      'overview',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ]);
    unmount();
  });

  it('invalidates the mutated profile and default agents reads once for createAgent', async () => {
    const holder: { current: SectionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(SectionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const agentKey = (input: Record<string, unknown>) => ['agentProfiles', 'agents', input];
    const nestedAgentKey = (input: Record<string, unknown>) => [
      'agentProfiles',
      'agents',
      { input, type: 'query' },
    ];
    const defaultKey = agentKey({ organizationId: 'org-1', includePersonal: true });
    const mutatedProfileKey = agentKey({ profileId: 'profile-1', organizationId: 'org-1' });
    const otherProfileKey = agentKey({ profileId: 'profile-2', organizationId: 'org-1' });
    const nestedDefaultKey = nestedAgentKey({ organizationId: null, includePersonal: true });
    const nestedMutatedKey = nestedAgentKey({ profileId: 'profile-1', organizationId: null });
    const nestedOtherKey = nestedAgentKey({ profileId: 'profile-2', organizationId: null });
    for (const key of [
      defaultKey,
      mutatedProfileKey,
      otherProfileKey,
      nestedDefaultKey,
      nestedMutatedKey,
      nestedOtherKey,
    ]) {
      queryClient.setQueryData(key, []);
    }
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).createAgent.mutateAsync({
        profileId: 'profile-1',
        slug: 'reviewer',
        name: 'reviewer',
        config: {},
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 5);
    const keys = invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey);
    expect(keys.filter(key => key?.[1] === 'agents')).toEqual([['agentProfiles', 'agents']]);
    expect(queryClient.getQueryState(defaultKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(mutatedProfileKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(otherProfileKey)?.isInvalidated).toBe(false);
    expect(queryClient.getQueryState(nestedDefaultKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(nestedMutatedKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(nestedOtherKey)?.isInvalidated).toBe(false);
    unmount();
  });
});

type InstructionMutationsResult = ReturnType<typeof useAgentProfileInstructionMutations>;

function InstructionMutationsProbe({
  holder,
  organizationId,
}: {
  holder: { current: InstructionMutationsResult | null };
  organizationId?: string;
}) {
  holder.current = useAgentProfileInstructionMutations(organizationId);
  return null;
}

describe('useAgentProfileInstructionMutations', () => {
  beforeEach(() => {
    for (const mutation of Object.values(mocks.mutations)) {
      mutation.mockReset().mockResolvedValue({ success: true });
    }
    mocks.toastError.mockReset();
    mocks.announceForAccessibility.mockReset();
  });

  it.each([
    {
      mutation: 'createInstruction' as const,
      run: (mutations: InstructionMutationsResult) =>
        mutations.createInstruction.mutateAsync({
          profileId: 'profile-1',
          name: 'rules',
          content: '# Rules',
        }),
    },
    {
      mutation: 'updateInstruction' as const,
      run: (mutations: InstructionMutationsResult) =>
        mutations.updateInstruction.mutateAsync({
          profileId: 'profile-1',
          instructionId: 'inst-1',
          name: 'renamed',
          content: '# Updated',
        }),
    },
    {
      mutation: 'deleteInstruction' as const,
      run: (mutations: InstructionMutationsResult) =>
        mutations.deleteInstruction.mutateAsync({
          profileId: 'profile-1',
          instructionId: 'inst-1',
        }),
    },
    {
      mutation: 'setInstructionEnabled' as const,
      run: (mutations: InstructionMutationsResult) =>
        mutations.setInstructionEnabled.mutateAsync({
          profileId: 'profile-1',
          instructionId: 'inst-1',
          enabled: false,
        }),
    },
  ])('announces $mutation errors to assistive technologies', async ({ mutation, run }) => {
    const message = `Could not save ${mutation}`;
    mocks.mutations[mutation].mockRejectedValueOnce(new Error(message));
    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' })
    );

    await act(async () => {
      await expect(run(current(holder))).rejects.toThrow(message);
    });

    await waitFor(() => mocks.announceForAccessibility.mock.calls.length > 0);
    expect(mocks.toastError).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalledWith(message, undefined);
    expect(mocks.announceForAccessibility).toHaveBeenCalledTimes(1);
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(message);
    unmount();
  });

  it('setInstructionEnabled updates metadata, full rows, and the single-instruction cache without invalidating', async () => {
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const instructionsKey = [
      'agentProfiles',
      'instructions',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const detailKey = [
      'agentProfiles',
      'instruction',
      { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
      { id: 'inst-2', name: 'other', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);
    queryClient.setQueryData(instructionsKey, [
      {
        id: 'inst-1',
        name: 'rules',
        content: '# Rules',
        enabled: true,
        createdAt: 't',
        updatedAt: 't',
      },
      {
        id: 'inst-2',
        name: 'other',
        content: '# Other',
        enabled: true,
        createdAt: 't',
        updatedAt: 't',
      },
    ]);
    queryClient.setQueryData(detailKey, {
      id: 'inst-1',
      name: 'rules',
      content: '# Rules',
      enabled: true,
      createdAt: 't',
      updatedAt: 't',
    });

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });

    const metadata = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(metadataKey);
    expect(metadata?.map(row => [row.id, row.enabled])).toEqual([
      ['inst-1', false],
      ['inst-2', true],
    ]);
    const instructions =
      queryClient.getQueryData<{ id: string; enabled: boolean }[]>(instructionsKey);
    expect(instructions?.map(row => [row.id, row.enabled])).toEqual([
      ['inst-1', false],
      ['inst-2', true],
    ]);
    expect(queryClient.getQueryData<{ enabled: boolean }>(detailKey)?.enabled).toBe(false);
    expect(invalidateSpy).not.toHaveBeenCalled();
    unmount();
  });

  it('setInstructionEnabled rolls metadata, full rows, and the instruction detail back when the server rejects', async () => {
    const pending = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled.mockReturnValueOnce(pending.promise);
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const instructionsKey = [
      'agentProfiles',
      'instructions',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const metadataRows = [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
    ];
    const fullRows = [
      {
        id: 'inst-1',
        name: 'rules',
        content: '# Rules',
        enabled: true,
        createdAt: 't',
        updatedAt: 't',
      },
    ];
    const detailKey = [
      'agentProfiles',
      'instruction',
      { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
    ];
    const detailRow = fullRows[0];
    queryClient.setQueryData(metadataKey, metadataRows);
    queryClient.setQueryData(instructionsKey, fullRows);
    queryClient.setQueryData(detailKey, detailRow);

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );

    let request: Promise<unknown> | undefined = undefined;
    act(() => {
      request = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === false;
    });

    await act(async () => {
      pending.reject(new Error('Could not update instruction'));
      await request?.catch(() => undefined);
    });

    expect(queryClient.getQueryData(metadataKey)).toEqual(metadataRows);
    expect(queryClient.getQueryData(instructionsKey)).toEqual(fullRows);
    expect(queryClient.getQueryData(detailKey)).toEqual(detailRow);
    expect(mocks.toastError).toHaveBeenCalledWith('Could not update instruction', undefined);
    unmount();
  });

  it('setInstructionEnabled rolls back only the failed row when toggles for different rows overlap', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ success: true });
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
      { id: 'inst-2', name: 'other', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ id: string; enabled: boolean }[]>(metadataKey);
      return rows?.find(row => row.id === 'inst-1')?.enabled === false;
    });

    await act(async () => {
      await current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-2',
        enabled: false,
      });
    });
    expect(
      queryClient
        .getQueryData<{ id: string; enabled: boolean }[]>(metadataKey)
        ?.map(row => [row.id, row.enabled])
    ).toEqual([
      ['inst-1', false],
      ['inst-2', false],
    ]);

    await act(async () => {
      first.reject(new Error('Could not update instruction'));
      await firstRequest?.catch(() => undefined);
    });

    expect(
      queryClient
        .getQueryData<{ id: string; enabled: boolean }[]>(metadataKey)
        ?.map(row => [row.id, row.enabled])
    ).toEqual([
      ['inst-1', true],
      ['inst-2', false],
    ]);
    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(mocks.toastError).toHaveBeenCalledWith('Could not update instruction', undefined);
    unmount();
  });

  it('reconciles a superseded same-row failure once the newer toggle settles', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    const detailKey = [
      'agentProfiles',
      'instruction',
      { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);
    queryClient.setQueryData(detailKey, {
      id: 'inst-1',
      name: 'rules',
      content: '# Rules',
      enabled: true,
      createdAt: 't',
      updatedAt: 't',
    });

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: true,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === true;
    });

    await act(async () => {
      first.reject(new Error('Could not update instruction'));
      await firstRequest?.catch(() => undefined);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ success: true });
      await secondRequest;
    });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
    ]);
    expect(mocks.toastError).toHaveBeenCalledWith('Could not update instruction', undefined);
    unmount();
  });

  it('reconciles when both same-row toggles fail, older failure first', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: true,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === true;
    });

    await act(async () => {
      first.reject(new Error('First failed'));
      await firstRequest?.catch(() => undefined);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      second.reject(new Error('Second failed'));
      await secondRequest?.catch(() => undefined);
    });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
    ]);
    unmount();
  });

  it('reconciles when both same-row toggles fail, newer failure first', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: true,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === true;
    });

    await act(async () => {
      second.reject(new Error('Second failed'));
      await secondRequest?.catch(() => undefined);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      first.reject(new Error('First failed'));
      await firstRequest?.catch(() => undefined);
    });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
    ]);
    unmount();
  });

  it('reconciles a later same-row burst after an optimistic cache write throws', async () => {
    const first = Promise.withResolvers<{ success: boolean }>();
    const second = Promise.withResolvers<{ success: boolean }>();
    mocks.mutations.setInstructionEnabled
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const queryClient = createTestQueryClient();
    const metadataKey = [
      'agentProfiles',
      'instructionsMetadata',
      { profileId: 'profile-1', organizationId: 'org-1' },
    ];
    queryClient.setQueryData(metadataKey, [
      { id: 'inst-1', name: 'rules', enabled: true, createdAt: 't', updatedAt: 't' },
    ]);

    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' }),
      { queryClient }
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');
    const setQueriesDataSpy = vi.spyOn(queryClient, 'setQueriesData').mockImplementationOnce(() => {
      throw new Error('cache write failed');
    });

    await act(async () => {
      await expect(
        current(holder).setInstructionEnabled.mutateAsync({
          profileId: 'profile-1',
          instructionId: 'inst-1',
          enabled: false,
        })
      ).rejects.toThrow('cache write failed');
    });
    setQueriesDataSpy.mockRestore();

    let firstRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      firstRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: false,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === false;
    });

    let secondRequest: Promise<unknown> | undefined = undefined;
    act(() => {
      secondRequest = current(holder).setInstructionEnabled.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        enabled: true,
      });
    });
    await waitFor(() => {
      const rows = queryClient.getQueryData<{ enabled: boolean }[]>(metadataKey);
      return rows?.[0]?.enabled === true;
    });

    await act(async () => {
      first.reject(new Error('Could not update instruction'));
      await firstRequest?.catch(() => undefined);
    });
    expect(invalidateSpy).not.toHaveBeenCalled();

    await act(async () => {
      second.resolve({ success: true });
      await secondRequest;
    });
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
    ]);
    unmount();
  });

  it('createInstruction invalidates instructions, metadata, summary, and lists', async () => {
    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).createInstruction.mutateAsync({
        profileId: 'profile-1',
        name: 'rules',
        content: '# Rules',
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 6);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      ['agentProfiles', 'overview', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('updateInstruction invalidates metadata and the targeted instruction detail', async () => {
    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).updateInstruction.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
        name: 'renamed',
        content: '# Updated',
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 4);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
    ]);
    unmount();
  });

  it('deleteInstruction invalidates metadata, the targeted instruction detail, summary, and lists', async () => {
    const holder: { current: InstructionMutationsResult | null } = { current: null };
    const { queryClient, unmount } = await renderWithProviders(
      createElement(InstructionMutationsProbe, { holder, organizationId: 'org-1' })
    );
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await current(holder).deleteInstruction.mutateAsync({
        profileId: 'profile-1',
        instructionId: 'inst-1',
      });
    });

    await waitFor(() => invalidateSpy.mock.calls.length === 7);
    expect(invalidateSpy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      ['agentProfiles', 'instructions', { profileId: 'profile-1', organizationId: 'org-1' }],
      [
        'agentProfiles',
        'instructionsMetadata',
        { profileId: 'profile-1', organizationId: 'org-1' },
      ],
      [
        'agentProfiles',
        'instruction',
        { profileId: 'profile-1', instructionId: 'inst-1', organizationId: 'org-1' },
      ],
      ['agentProfiles', 'overview', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'get', { profileId: 'profile-1', organizationId: 'org-1' }],
      ['agentProfiles', 'list', { organizationId: 'org-1' }],
      ['agentProfiles', 'listCombined', { organizationId: 'org-1' }],
    ]);
    unmount();
  });
});
