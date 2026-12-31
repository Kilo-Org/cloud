import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { type LastSelectedModel } from '@/lib/hooks/agent-model-preference';
import { nextMutationGeneration } from '@/lib/hooks/mutation-generations';
import { trpcClient } from '@/lib/trpc';

// Last-selected is per user too, so rapid picks in two org scopes still land in
// the order the user made them. Picker and agent writes share this chain key.
const LAST_SELECTED_CHAIN_KEY = 'model-preferences-last-selected';

type LastSelectedMutationResult = { success: boolean };

export type LastSelectedSaveResult = {
  result: LastSelectedMutationResult;
  generation: number;
};

/**
 * Run an operation serialized with picker and agent last-selected writes and
 * stamp its cache generation when it takes the chain slot. Stamping here gives
 * both writers one queue-ordered generation source: the generation order
 * matches the serialized write order, so the last write to land on the server
 * owns the newest generation.
 */
export function chainLastSelectedPreference<T>(
  generationKey: string,
  run: (generation: number) => Promise<T>
): Promise<T> {
  return chainAccountSave(LAST_SELECTED_CHAIN_KEY, () =>
    run(nextMutationGeneration(generationKey))
  );
}

/** Write the canonical last-selected model preference through the shared queue. */
export function saveLastSelectedPreference(
  selection: LastSelectedModel,
  generationKey: string
): Promise<LastSelectedSaveResult> {
  const payload = selection.variant
    ? { model: selection.model, variant: selection.variant }
    : { model: selection.model };
  return chainLastSelectedPreference(generationKey, async generation => {
    const result = await trpcClient.modelPreferences.setLastSelected.mutate(payload);
    return { result, generation };
  });
}

/** Clear the canonical last-selected model preference through the shared queue. */
export function clearLastSelectedPreference(
  generationKey: string
): Promise<LastSelectedMutationResult> {
  return chainLastSelectedPreference(generationKey, () =>
    trpcClient.modelPreferences.clearLastSelected.mutate()
  );
}
