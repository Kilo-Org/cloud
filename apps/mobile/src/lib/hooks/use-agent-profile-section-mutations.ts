/* eslint-disable max-lines -- one hook owns section CRUD, optimistic toggle/reorder bursts, and invalidation contracts */
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  type AgentProfileSection,
  applyOptimisticFilterUpdate,
  invalidateAgentProfileLists,
  invalidateAgentProfileSection,
  invalidateAgentProfileSectionToggle,
  invalidateAgentProfileSummary,
  type OptimisticMutationContext,
  rollbackOptimisticMutation,
  withOrganization,
  withRowEnabled,
} from '@/lib/hooks/agent-profile-mutation-helpers';
import {
  type AgentProfileKiloCommandRow,
  type AgentProfileMcpServerRow,
} from '@/lib/hooks/agent-profile-types';
import {
  isLatestMutationGeneration,
  isLatestMutationGenerationForAccount,
} from '@/lib/hooks/mutation-generations';
import { useTRPC } from '@/lib/trpc';

// Optimistic writes on the same cache region are generation-stamped so an older
// mutation's rollback cannot stomp a newer mutation's optimistic value.
const MCP_MUTATION_KEY = 'agentProfiles:mcp';
const KILO_COMMAND_MUTATION_KEY = 'agentProfiles:kiloCommand';

/** In-flight optimistic section writes for one profile region. */
type SectionToggleBurst = {
  epoch: number;
  pending: Set<number>;
  dirty: boolean;
};

type SectionToggleContext = OptimisticMutationContext & {
  mutationKey: string;
  epoch: number;
  section: AgentProfileSection;
};

/**
 * Shared across mounted hook instances so a failure in one instance's burst
 * still reaches the latest mutation's reconciliation in another. Keys include
 * the account epoch (on the burst), organization, profile, and mutation region
 * so unrelated profiles or accounts never coalesce into one reconciliation.
 */
const sectionToggleBursts = new Map<string, SectionToggleBurst>();

function sectionMutationKey(
  mutationKeyBase: string,
  organizationId: string | undefined,
  profileId: string
): string {
  return `${mutationKeyBase}:${organizationId ?? 'personal'}:${profileId}`;
}

/**
 * Reorder the local kilo commands to match `orderedIds`. Ids the server no
 * longer has keep their relative position at the end, so a stale client list
 * can never drop a command from the cache.
 */
function withKiloCommandOrder(
  commands: readonly AgentProfileKiloCommandRow[],
  orderedIds: readonly string[]
): AgentProfileKiloCommandRow[] {
  const byId = new Map(commands.map(command => [command.id, command]));
  const next = orderedIds.flatMap(id => {
    const command = byId.get(id);
    if (command === undefined) {
      return [];
    }
    byId.delete(id);
    return [command];
  });
  return [...next, ...byId.values()];
}

/**
 * The MCP server, agent, and kilo (slash) command mutations. Each carries the
 * hook's organization context, toasts a failed server call exactly once, and
 * invalidates only the affected section, profile summary, and owner-scoped
 * list queries so they reconcile with server truth.
 *
 * The enabled toggles and the kilo-command reorder are optimistic: they write
 * the section query the screen renders, not the whole-profile read, and a
 * successful write leaves the cache as server truth without invalidating. A
 * failed latest generation rolls back its snapshot and marks the burst dirty;
 * a superseded same-region failure marks the burst dirty too, and the burst
 * reconciles once it drains by invalidating only that section and the profile
 * detail.
 */
export function useAgentProfileSectionMutations(organizationId?: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();

  const invalidateLists = () => {
    invalidateAgentProfileLists(queryClient, trpc.agentProfiles, organizationId);
  };
  const invalidateSummary = (profileId: string) => {
    invalidateAgentProfileSummary(queryClient, trpc.agentProfiles, { profileId, organizationId });
  };
  const invalidateSection = (section: AgentProfileSection, profileId: string) => {
    invalidateAgentProfileSection(queryClient, trpc.agentProfiles, {
      section,
      profileId,
      organizationId,
    });
  };
  const invalidateToggle = (section: AgentProfileSection, profileId: string) => {
    invalidateAgentProfileSectionToggle(queryClient, trpc.agentProfiles, {
      section,
      profileId,
      organizationId,
    });
  };
  const toastError = (error: { message: string }) => {
    toast.error(agentProfileMutationErrorMessage(error.message));
  };
  /** Settles one optimistic write and reconciles the region once it drains dirty. */
  const settleSectionToggle = (context: SectionToggleContext, variables: { profileId: string }) => {
    const burst = sectionToggleBursts.get(context.mutationKey);
    if (!burst || burst.epoch !== context.epoch) {
      return;
    }
    burst.pending.delete(context.generation);
    if (burst.pending.size > 0) {
      return;
    }
    sectionToggleBursts.delete(context.mutationKey);
    if (!burst.dirty || !isCurrentAuthEpoch(context.epoch)) {
      return;
    }
    invalidateToggle(context.section, variables.profileId);
  };
  const handleSectionToggleError = (
    error: { message: string },
    variables: { profileId: string },
    context: SectionToggleContext | undefined
  ) => {
    if (context) {
      if (isLatestMutationGeneration(context.mutationKey, context.generation)) {
        rollbackOptimisticMutation(queryClient, context.mutationKey, context);
        // The snapshot can predate a concurrent create/update/delete of
        // another row in this section (those mutations do not stamp this
        // toggle key), and an ambiguous failure may have committed
        // server-side. Reconcile with server truth instead of trusting the
        // rollback alone.
        const burst = sectionToggleBursts.get(context.mutationKey);
        if (burst?.epoch === context.epoch) {
          burst.dirty = true;
        } else if (isCurrentAuthEpoch(context.epoch)) {
          invalidateToggle(context.section, variables.profileId);
        }
      } else if (isLatestMutationGenerationForAccount(context.mutationKey, context.generation)) {
        // Sign-out ended the latest generation; reconcile with server truth
        // instead of rolling back over it.
        invalidateToggle(context.section, variables.profileId);
      } else if (isCurrentAuthEpoch(context.epoch)) {
        // A newer write for the same region owns the cache; mark the burst
        // dirty so the latest generation reconciles when it settles.
        const burst = sectionToggleBursts.get(context.mutationKey);
        if (burst?.epoch === context.epoch) {
          burst.dirty = true;
        }
      }
      settleSectionToggle(context, variables);
    }
    toastError(error);
  };
  const registerSectionToggle = (
    context: OptimisticMutationContext,
    mutationKey: string,
    section: AgentProfileSection
  ): SectionToggleContext => {
    const epoch = currentAuthEpoch();
    const existingBurst = sectionToggleBursts.get(mutationKey);
    const burst: SectionToggleBurst =
      existingBurst?.epoch === epoch
        ? existingBurst
        : { epoch, pending: new Set<number>(), dirty: false };
    burst.pending.add(context.generation);
    if (burst !== existingBurst) {
      sectionToggleBursts.set(mutationKey, burst);
    }
    return { ...context, mutationKey, epoch, section };
  };
  // `networkMode: 'always'` keeps a section save settling while the online
  // manager is offline (NetInfo can misreport while the backend is reachable):
  // the request either succeeds or fails fast, so `isPending` can never stick.
  const callbacks = {
    networkMode: 'always' as const,
    onError: (error: { message: string }) => {
      toastError(error);
    },
  };
  // Creating or deleting a row changes collection counts in the profile
  // overview and lists; an update only changes the section and profile detail.
  const createOrDeleteCallbacks = (section: AgentProfileSection) => ({
    ...callbacks,
    onSuccess: (_data: unknown, { profileId }: { profileId: string }) => {
      invalidateSection(section, profileId);
      invalidateSummary(profileId);
      invalidateLists();
    },
  });
  const updateCallbacks = (section: AgentProfileSection) => ({
    ...callbacks,
    onSuccess: (_data: unknown, { profileId }: { profileId: string }) => {
      invalidateToggle(section, profileId);
    },
  });

  const createMcp = useMutation(
    withOrganization(
      trpc.agentProfiles.createMcp.mutationOptions(createOrDeleteCallbacks('mcpServers')),
      organizationId
    )
  );
  const updateMcp = useMutation(
    withOrganization(
      trpc.agentProfiles.updateMcp.mutationOptions(updateCallbacks('mcpServers')),
      organizationId
    )
  );
  const deleteMcp = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteMcp.mutationOptions(createOrDeleteCallbacks('mcpServers')),
      organizationId
    )
  );
  const createAgent = useMutation(
    withOrganization(
      trpc.agentProfiles.createAgent.mutationOptions(createOrDeleteCallbacks('agents')),
      organizationId
    )
  );
  const updateAgent = useMutation(
    withOrganization(
      trpc.agentProfiles.updateAgent.mutationOptions(updateCallbacks('agents')),
      organizationId
    )
  );
  const deleteAgent = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteAgent.mutationOptions(createOrDeleteCallbacks('agents')),
      organizationId
    )
  );
  const createKiloCommand = useMutation(
    withOrganization(
      trpc.agentProfiles.createKiloCommand.mutationOptions(createOrDeleteCallbacks('kiloCommands')),
      organizationId
    )
  );
  const updateKiloCommand = useMutation(
    withOrganization(
      trpc.agentProfiles.updateKiloCommand.mutationOptions(updateCallbacks('kiloCommands')),
      organizationId
    )
  );
  const deleteKiloCommand = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteKiloCommand.mutationOptions(createOrDeleteCallbacks('kiloCommands')),
      organizationId
    )
  );

  const setMcpEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setMcpEnabled.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const mutationKey = sectionMutationKey(
            MCP_MUTATION_KEY,
            organizationId,
            variables.profileId
          );
          const serversFilter = trpc.agentProfiles.mcpServers.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const context = await applyOptimisticFilterUpdate<AgentProfileMcpServerRow>({
            queryClient,
            mutationKey,
            filter: serversFilter,
            update: old => withRowEnabled(old, variables.mcpServerId, variables.enabled),
          });
          return registerSectionToggle(context, mutationKey, 'mcpServers');
        },
        onSuccess: (_data, variables, context) => {
          settleSectionToggle(context, variables);
        },
        onError: handleSectionToggleError,
      }),
      organizationId
    )
  );

  const setKiloCommandEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setKiloCommandEnabled.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const mutationKey = sectionMutationKey(
            KILO_COMMAND_MUTATION_KEY,
            organizationId,
            variables.profileId
          );
          const commandsFilter = trpc.agentProfiles.kiloCommands.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const context = await applyOptimisticFilterUpdate<AgentProfileKiloCommandRow>({
            queryClient,
            mutationKey,
            filter: commandsFilter,
            update: old => withRowEnabled(old, variables.commandId, variables.enabled),
          });
          return registerSectionToggle(context, mutationKey, 'kiloCommands');
        },
        onSuccess: (_data, variables, context) => {
          settleSectionToggle(context, variables);
        },
        onError: handleSectionToggleError,
      }),
      organizationId
    )
  );

  const reorderKiloCommands = useMutation(
    withOrganization(
      trpc.agentProfiles.reorderKiloCommands.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const mutationKey = sectionMutationKey(
            KILO_COMMAND_MUTATION_KEY,
            organizationId,
            variables.profileId
          );
          const commandsFilter = trpc.agentProfiles.kiloCommands.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const context = await applyOptimisticFilterUpdate<AgentProfileKiloCommandRow>({
            queryClient,
            mutationKey,
            filter: commandsFilter,
            update: old => withKiloCommandOrder(old, variables.orderedIds),
          });
          return registerSectionToggle(context, mutationKey, 'kiloCommands');
        },
        onSuccess: (_data, variables, context) => {
          settleSectionToggle(context, variables);
        },
        onError: handleSectionToggleError,
      }),
      organizationId
    )
  );

  return {
    createMcp,
    updateMcp,
    deleteMcp,
    setMcpEnabled,
    createAgent,
    updateAgent,
    deleteAgent,
    createKiloCommand,
    updateKiloCommand,
    deleteKiloCommand,
    setKiloCommandEnabled,
    reorderKiloCommands,
  };
}
