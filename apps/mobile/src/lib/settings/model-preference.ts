import { hashKey } from '@tanstack/react-query';
import { createTRPCOptionsProxy } from '@trpc/tanstack-react-query';
import { type MobileRouter } from '@kilocode/trpc/mobile';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  type LastSelectedModel,
  type ModelPreferenceEntry,
} from '@/lib/hooks/agent-model-preference';
import { chainLastSelectedPreference } from '@/lib/hooks/model-preference-sync';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';
import { setDefaultModelForContext } from '@/lib/hooks/use-persisted-agent-model';
import { queryClient } from '@/lib/query-client';
import { trpcClient } from '@/lib/trpc';

const trpcOptions = createTRPCOptionsProxy<MobileRouter>({ client: trpcClient, queryClient });

type CachedModelPreferences = {
  favorites: string[];
  lastSelected: LastSelectedModel | null;
};

export type ModelPreferenceUpdate =
  | { action: 'set'; entry: ModelPreferenceEntry }
  | { action: 'clear' }
  | { action: 'local'; entry: ModelPreferenceEntry };

function modelPreferenceQueryKey(organizationId: string | undefined) {
  const input = organizationId === undefined ? undefined : { organizationId };
  return trpcOptions.modelPreferences.get.queryKey(input);
}

function modelPreferenceGenerationKey(organizationId: string | undefined): string {
  return hashKey(modelPreferenceQueryKey(organizationId));
}

/** Stamp a model preference write before an async read it depends on. */
export function nextModelPreferenceGeneration(organizationId: string | undefined): number {
  return nextMutationGeneration(modelPreferenceGenerationKey(organizationId));
}

/**
 * Read the canonical server preference, decide the update, mutate the server
 * and publish the result as one serialized operation on the shared
 * last-selected queue. Running the read-modify-write inside the chain means a
 * settings write waits for an in-flight picker write and reads its result;
 * stamping the generation only once this operation owns the chain slot avoids
 * invalidating an older write's publication. A newer write that starts while
 * this operation is reading or mutating advances the generation and wins.
 */
export async function applyModelPreference(
  organizationId: string | undefined,
  decide: (current: LastSelectedModel | null) => ModelPreferenceUpdate
): Promise<void> {
  await chainLastSelectedPreference(async () => {
    const authEpoch = currentAuthEpoch();
    const queryKey = modelPreferenceQueryKey(organizationId);
    const generationKey = modelPreferenceGenerationKey(organizationId);
    const generation = nextMutationGeneration(generationKey);
    const input = organizationId === undefined ? undefined : { organizationId };
    const preferences = await trpcClient.modelPreferences.get.query(input);
    if (
      !isCurrentAuthEpoch(authEpoch) ||
      isSignOutActive() ||
      !isLatestMutationGeneration(generationKey, generation)
    ) {
      return;
    }
    const update = decide(preferences.lastSelected);
    if (update.action === 'set') {
      await trpcClient.modelPreferences.setLastSelected.mutate(
        update.entry.variant
          ? { model: update.entry.model, variant: update.entry.variant }
          : { model: update.entry.model }
      );
    } else if (update.action === 'clear') {
      await trpcClient.modelPreferences.clearLastSelected.mutate();
    }
    if (
      !isCurrentAuthEpoch(authEpoch) ||
      isSignOutActive() ||
      !isLatestMutationGeneration(generationKey, generation)
    ) {
      return;
    }
    const entry: ModelPreferenceEntry =
      update.action === 'clear' ? { model: '', variant: '' } : update.entry;
    setDefaultModelForContext(organizationId, entry);
    if (update.action === 'local') {
      return;
    }
    const lastSelected: LastSelectedModel | null =
      update.action === 'clear'
        ? null
        : { model: entry.model, ...(entry.variant ? { variant: entry.variant } : {}) };
    queryClient.setQueryData<CachedModelPreferences>(queryKey, previous =>
      previous === undefined ? previous : { ...previous, lastSelected }
    );
    await queryClient.invalidateQueries({
      queryKey: trpcOptions.modelPreferences.get.queryKey(),
    });
  });
}
