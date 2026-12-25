import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner-native';

import { agentProfileMutationErrorMessage } from '@/lib/agent-profile-error-copy';
import {
  invalidateAgentProfileLists,
  invalidateAgentProfileSection,
  invalidateAgentProfileSectionToggle,
  invalidateAgentProfileSummary,
  withOrganization,
} from '@/lib/hooks/agent-profile-mutation-helpers';
import { type AgentProfileInstructionRow } from '@/lib/hooks/agent-profile-types';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { useTRPC } from '@/lib/trpc';

// Optimistic writes on the same cache region are generation-stamped so an older
// mutation's rollback cannot stomp a newer mutation's optimistic value.
const INSTRUCTION_MUTATION_KEY = 'agentProfiles:instruction';

function withInstructionEnabled(
  instructions: AgentProfileInstructionRow[],
  instructionId: string,
  enabled: boolean
): AgentProfileInstructionRow[] {
  return instructions.map(instruction =>
    instruction.id === instructionId ? { ...instruction, enabled } : instruction
  );
}

/**
 * Every mutation the profile Instructions screen calls. A failed call toasts
 * `error.message` once, and each success invalidates only the section, profile
 * summary, and owner-scoped lists that the change can affect.
 *
 * `setInstructionEnabled` is optimistic: it snapshots the section read in
 * `onMutate`, rolls back in `onError` (latest generation only), and invalidates
 * again in `onSettled` to reconcile.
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
          const sectionFilter = trpc.agentProfiles.instructions.queryFilter({
            profileId: variables.profileId,
            organizationId,
          });
          await queryClient.cancelQueries(sectionFilter);
          const generation = nextMutationGeneration(INSTRUCTION_MUTATION_KEY);
          const previous = queryClient.getQueriesData<AgentProfileInstructionRow[]>(sectionFilter);
          queryClient.setQueriesData<AgentProfileInstructionRow[]>(sectionFilter, old =>
            old ? withInstructionEnabled(old, variables.instructionId, variables.enabled) : old
          );
          return { generation, previous };
        },
        onError: (error, _variables, context) => {
          if (context && isLatestMutationGeneration(INSTRUCTION_MUTATION_KEY, context.generation)) {
            for (const [key, data] of context.previous) {
              queryClient.setQueryData(key, data);
            }
          }
          toastError(error);
        },
        onSettled: (_data, _error, variables) => {
          invalidateAgentProfileSectionToggle(queryClient, trpc.agentProfiles, {
            section: 'instructions',
            profileId: variables.profileId,
            organizationId,
          });
        },
      }),
      organizationId
    )
  );

  return { createInstruction, updateInstruction, deleteInstruction, setInstructionEnabled };
}
