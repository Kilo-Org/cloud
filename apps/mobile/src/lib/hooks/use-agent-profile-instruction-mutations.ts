import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import {
  invalidateAgentProfileLists,
  invalidateAgentProfileSection,
  invalidateAgentProfileSummary,
  rollbackOptimisticMutation,
  snapshotOptimisticQueries,
  withOrganization,
  withRowEnabled,
} from '@/lib/hooks/agent-profile-mutation-helpers';
import {
  type AgentProfileInstructionMetadataRow,
  type AgentProfileInstructionRow,
} from '@/lib/hooks/agent-profile-types';
import { useTRPC } from '@/lib/trpc';

// Optimistic writes on the same cache region are generation-stamped so an older
// mutation's rollback cannot stomp a newer mutation's optimistic value.
const INSTRUCTION_MUTATION_KEY = 'agentProfiles:instruction';

/**
 * Every mutation the profile Instructions screen calls. A failed call toasts
 * `error.message` once, and each success invalidates only the section, profile
 * summary, and owner-scoped lists that the change can affect.
 *
 * `setInstructionEnabled` is optimistic: it snapshots the metadata list, full
 * instruction list, and any cached single-instruction reads, applies the
 * confirmed `enabled` flag directly to each cache, and rolls back in `onError`
 * (latest generation only) instead of refetching the section or profile summary.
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
    void queryClient.invalidateQueries(
      trpc.agentProfiles.instructionsMetadata.queryFilter({ profileId, organizationId })
    );
    void queryClient.invalidateQueries(
      trpc.agentProfiles.instruction.queryFilter({ profileId, organizationId })
    );
  };
  const toastError = (error: { message: string }) => {
    toast.error(agentProfileMutationErrorMessage(error.message));
  };
  // `networkMode: 'always'` keeps a save settling while the online manager is
  // offline, so the sheet's save button always returns to idle.
  const callbacks = {
    networkMode: 'always' as const,
    onError: (error: { message: string }) => {
      toastError(error);
    },
  };
  const createOrDeleteCallbacks = {
    ...callbacks,
    onSuccess: (_data: unknown, { profileId }: { profileId: string }) => {
      invalidateSection(profileId);
      invalidateSummary(profileId);
      invalidateLists();
    },
  };
  const updateCallbacks = {
    ...callbacks,
    onSuccess: (_data: unknown, { profileId }: { profileId: string }) => {
      invalidateSection(profileId);
      invalidateSummary(profileId);
    },
  };

  const createInstruction = useMutation(
    withOrganization(
      trpc.agentProfiles.createInstruction.mutationOptions(createOrDeleteCallbacks),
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
      trpc.agentProfiles.deleteInstruction.mutationOptions(createOrDeleteCallbacks),
      organizationId
    )
  );

  const setInstructionEnabled = useMutation(
    withOrganization(
      trpc.agentProfiles.setInstructionEnabled.mutationOptions({
        ...callbacks,
        onMutate: async variables => {
          const metadataFilter = trpc.agentProfiles.instructionsMetadata.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const sectionFilter = trpc.agentProfiles.instructions.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const instructionFilter = trpc.agentProfiles.instruction.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          const context = await snapshotOptimisticQueries(queryClient, INSTRUCTION_MUTATION_KEY, [
            metadataFilter,
            sectionFilter,
            instructionFilter,
          ]);
          queryClient.setQueriesData<AgentProfileInstructionMetadataRow[]>(metadataFilter, old =>
            old ? withRowEnabled(old, variables.instructionId, variables.enabled) : old
          );
          queryClient.setQueriesData<AgentProfileInstructionRow[]>(sectionFilter, old =>
            old ? withRowEnabled(old, variables.instructionId, variables.enabled) : old
          );
          queryClient.setQueriesData<AgentProfileInstructionRow | undefined>(
            instructionFilter,
            old =>
              old && old.id === variables.instructionId
                ? { ...old, enabled: variables.enabled }
                : old
          );
          return context;
        },
        onError: (error, _variables, context) => {
          rollbackOptimisticMutation(queryClient, INSTRUCTION_MUTATION_KEY, context);
          toastError(error);
        },
      }),
      organizationId
    )
  );

  return { createInstruction, updateInstruction, deleteInstruction, setInstructionEnabled };
}
