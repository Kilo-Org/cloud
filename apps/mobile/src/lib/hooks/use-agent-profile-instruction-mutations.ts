import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  invalidateAgentProfileLists,
  invalidateAgentProfileSection,
  invalidateAgentProfileSectionToggle,
  invalidateAgentProfileSummary,
  withOrganization,
  withRowEnabled,
} from '@/lib/hooks/agent-profile-mutation-helpers';
import {
  type AgentProfileInstructionMetadataRow,
  type AgentProfileInstructionRow,
} from '@/lib/hooks/agent-profile-types';
import {
  isLatestMutationGeneration,
  isLatestMutationGenerationForAccount,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useTRPC } from '@/lib/trpc';

// Optimistic writes on the same cache region are generation-stamped so an older
// mutation's rollback cannot stomp a newer mutation's optimistic value.
const INSTRUCTION_MUTATION_KEY = 'agentProfiles:instruction';

/** One toggle's previous enabled value for the instruction it changed. */
type InstructionToggleContext = {
  mutationKey: string;
  generation: number;
  epoch: number;
  previousEnabled: boolean | undefined;
};

/** In-flight toggles for one instruction row, so a superseded failure still reconciles. */
type InstructionToggleBurst = {
  epoch: number;
  pending: Set<number>;
  dirty: boolean;
};

/**
 * Shared across every mounted hook instance so a failure in one instance's
 * burst still reaches the latest mutation's reconciliation in another. The
 * epoch ties each burst to the account that started it.
 */
const instructionToggleBursts = new Map<string, InstructionToggleBurst>();

/**
 * Every mutation the profile Instructions screen calls. A failed call toasts
 * `error.message` once, and each success invalidates only the section, profile
 * summary, and owner-scoped lists that the change can affect.
 *
 * `setInstructionEnabled` is optimistic: it reads the previous enabled value in
 * `onMutate`, updates the metadata, full-list, and single-instruction caches
 * immediately, and restores only the toggled row in `onError`. Each row has its
 * own generation so a failed toggle for one instruction cannot stomp another
 * instruction's newer optimistic value; a superseded same-row failure marks
 * the row dirty and the burst invalidates once its latest generation settles.
 * A successful toggle invalidates nothing, so neither the list nor the full
 * profile detail is refetched.
 */
export function useAgentProfileInstructionMutations(organizationId?: string) {
  const trpc = useTRPC();
  const queryClient = useQueryClient();
  const invalidateLists = () => {
    invalidateAgentProfileLists(queryClient, trpc.agentProfiles, organizationId);
  };
  const invalidateSummary = (profileId: string) => {
    invalidateAgentProfileSummary(queryClient, trpc.agentProfiles, { profileId, organizationId });
  };
  const invalidateSection = (profileId: string) => {
    invalidateAgentProfileSection(queryClient, trpc.agentProfiles, {
      section: 'instructions',
      profileId,
      organizationId,
    });
  };
  const invalidateToggle = (profileId: string) => {
    invalidateAgentProfileSectionToggle(queryClient, trpc.agentProfiles, {
      section: 'instructions',
      profileId,
      organizationId,
    });
  };
  const invalidateInstruction = (profileId: string, instructionId: string) => {
    void queryClient.invalidateQueries({
      queryKey: trpc.agentProfiles.instruction.queryKey({
        profileId,
        instructionId,
        organizationId,
      }),
    });
  };
  const toastError = (error: { message: string }) => {
    toast.error(agentProfileMutationErrorMessage(error.message));
  };
  /** Settles one toggle of a burst and reconciles the row once it drains dirty. */
  const settleToggle = (
    context: InstructionToggleContext,
    variables: { profileId: string; instructionId: string }
  ) => {
    const burst = instructionToggleBursts.get(context.mutationKey);
    if (!burst || burst.epoch !== context.epoch) {
      return;
    }
    burst.pending.delete(context.generation);
    if (burst.pending.size > 0) {
      return;
    }
    instructionToggleBursts.delete(context.mutationKey);
    if (!burst.dirty || !isCurrentAuthEpoch(context.epoch)) {
      return;
    }
    // One reconciliation for the whole failed burst restores server truth.
    invalidateSection(variables.profileId);
    invalidateInstruction(variables.profileId, variables.instructionId);
  };
  // `networkMode: 'always'` keeps a save settling while the online manager is
  // offline, so the sheet's save button always returns to idle.
  const callbacks = {
    networkMode: 'always' as const,
    onError: (error: { message: string }) => {
      toastError(error);
    },
  };
  const createCallbacks = {
    ...callbacks,
    onSuccess: (_data: unknown, { profileId }: { profileId: string }) => {
      invalidateSection(profileId);
      invalidateSummary(profileId);
      invalidateLists();
    },
  };
  const updateCallbacks = {
    ...callbacks,
    onSuccess: (
      _data: unknown,
      { profileId, instructionId }: { profileId: string; instructionId: string }
    ) => {
      invalidateInstruction(profileId, instructionId);
      invalidateToggle(profileId);
    },
  };
  const deleteCallbacks = {
    ...callbacks,
    onSuccess: (
      _data: unknown,
      { profileId, instructionId }: { profileId: string; instructionId: string }
    ) => {
      invalidateSection(profileId);
      invalidateInstruction(profileId, instructionId);
      invalidateSummary(profileId);
      invalidateLists();
    },
  };

  const createInstruction = useMutation(
    withOrganization(
      trpc.agentProfiles.createInstruction.mutationOptions(createCallbacks),
      organizationId
    )
  );
  const updateInstruction = useMutation(
    withOrganization(
      trpc.agentProfiles.updateInstruction.mutationOptions(updateCallbacks),
      organizationId
    )
  );
  const deleteInstruction = useMutation(
    withOrganization(
      trpc.agentProfiles.deleteInstruction.mutationOptions(deleteCallbacks),
      organizationId
    )
  );

  const setInstructionEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setInstructionEnabled.mutationOptions({
        ...callbacks,
        onMutate: async (variables): Promise<InstructionToggleContext> => {
          const metadataFilter = trpc.agentProfiles.instructionsMetadata.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const instructionsFilter = trpc.agentProfiles.instructions.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const detailKey = trpc.agentProfiles.instruction.queryKey({
            profileId: variables.profileId,
            instructionId: variables.instructionId,
            organizationId,
          });
          const mutationKey = `${INSTRUCTION_MUTATION_KEY}:${organizationId ?? 'personal'}:${variables.profileId}:${variables.instructionId}`;
          await Promise.all([
            queryClient.cancelQueries(metadataFilter),
            queryClient.cancelQueries(instructionsFilter),
            queryClient.cancelQueries({ queryKey: detailKey }),
          ]);
          const findCachedEnabled = (): boolean | undefined => {
            for (const [, rows] of queryClient.getQueriesData<AgentProfileInstructionMetadataRow[]>(
              metadataFilter
            )) {
              const row = rows?.find(entry => entry.id === variables.instructionId);
              if (row) {
                return row.enabled;
              }
            }
            for (const [, rows] of queryClient.getQueriesData<AgentProfileInstructionRow[]>(
              instructionsFilter
            )) {
              const row = rows?.find(entry => entry.id === variables.instructionId);
              if (row) {
                return row.enabled;
              }
            }
            const detail = queryClient.getQueryData<AgentProfileInstructionRow>(detailKey);
            return detail?.id === variables.instructionId ? detail.enabled : undefined;
          };
          const previousEnabled = findCachedEnabled();
          const generation = nextMutationGeneration(mutationKey);
          const epoch = currentAuthEpoch();
          const existingBurst = instructionToggleBursts.get(mutationKey);
          const burst: InstructionToggleBurst =
            existingBurst?.epoch === epoch
              ? existingBurst
              : { epoch, pending: new Set<number>(), dirty: false };
          const update = <T extends { id: string; enabled: boolean }>(rows: T[]) =>
            withRowEnabled(rows, variables.instructionId, variables.enabled);
          queryClient.setQueriesData<AgentProfileInstructionMetadataRow[]>(metadataFilter, old =>
            old ? update(old) : old
          );
          queryClient.setQueriesData<AgentProfileInstructionRow[]>(instructionsFilter, old =>
            old ? update(old) : old
          );
          queryClient.setQueryData<AgentProfileInstructionRow>(detailKey, old =>
            old && old.id === variables.instructionId ? { ...old, enabled: variables.enabled } : old
          );
          // Register only once the optimistic writes succeeded: a throwing
          // updater rejects `onMutate` without a context, so a pre-registered
          // generation would stay pending forever and poison the burst.
          burst.pending.add(generation);
          if (burst !== existingBurst) {
            instructionToggleBursts.set(mutationKey, burst);
          }
          return {
            mutationKey,
            generation,
            epoch,
            previousEnabled,
          };
        },
        onSuccess: (_data, variables, context) => {
          settleToggle(context, variables);
        },
        onError: (error, variables, context) => {
          if (context) {
            if (isLatestMutationGeneration(context.mutationKey, context.generation)) {
              if (context.previousEnabled !== undefined) {
                const previousEnabled = context.previousEnabled;
                const restore = <T extends { id: string; enabled: boolean }>(rows: T[]) =>
                  withRowEnabled(rows, variables.instructionId, previousEnabled);
                const metadataFilter = trpc.agentProfiles.instructionsMetadata.queryFilter({
                  profileId: variables.profileId,
                  organizationId,
                });
                const instructionsFilter = trpc.agentProfiles.instructions.queryFilter({
                  profileId: variables.profileId,
                  organizationId,
                });
                const detailKey = trpc.agentProfiles.instruction.queryKey({
                  profileId: variables.profileId,
                  instructionId: variables.instructionId,
                  organizationId,
                });
                queryClient.setQueriesData<AgentProfileInstructionMetadataRow[]>(
                  metadataFilter,
                  old => (old ? restore(old) : old)
                );
                queryClient.setQueriesData<AgentProfileInstructionRow[]>(instructionsFilter, old =>
                  old ? restore(old) : old
                );
                queryClient.setQueryData<AgentProfileInstructionRow>(detailKey, old =>
                  old && old.id === variables.instructionId
                    ? { ...old, enabled: previousEnabled }
                    : old
                );
              }
            } else if (
              isLatestMutationGenerationForAccount(context.mutationKey, context.generation)
            ) {
              // Sign-out ended the latest generation; reconcile with server
              // truth instead of rolling back over it.
              invalidateSection(variables.profileId);
              invalidateInstruction(variables.profileId, variables.instructionId);
            } else if (isCurrentAuthEpoch(context.epoch)) {
              // A newer toggle for the same row owns the cache; mark the row
              // dirty so the latest generation reconciles with server truth
              // instead of rolling back over its optimistic value.
              const burst = instructionToggleBursts.get(context.mutationKey);
              if (burst?.epoch === context.epoch) {
                burst.dirty = true;
              }
            }
          }
          if (context) {
            settleToggle(context, variables);
          }
          toastError(error);
        },
      }),
      organizationId
    )
  );

  return { createInstruction, updateInstruction, deleteInstruction, setInstructionEnabled };
}
