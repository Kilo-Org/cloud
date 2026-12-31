import { chainAccountSave } from '@/lib/hooks/account-save-chain';
import { type LastSelectedModel } from '@/lib/hooks/agent-model-preference';
import { trpcClient } from '@/lib/trpc';

// Last-selected is per user too, so rapid picks in two org scopes still land in
// the order the user made them. Picker and agent writes share this chain key.
const LAST_SELECTED_CHAIN_KEY = 'model-preferences-last-selected';

type LastSelectedMutationResult = { success: boolean };

/** Run an operation serialized with picker and agent last-selected writes. */
export function chainLastSelectedPreference<T>(run: () => Promise<T>): Promise<T> {
  return chainAccountSave(LAST_SELECTED_CHAIN_KEY, run);
}

/** Write the canonical last-selected model preference through the shared queue. */
export function saveLastSelectedPreference(
  selection: LastSelectedModel
): Promise<LastSelectedMutationResult> {
  const payload = selection.variant
    ? { model: selection.model, variant: selection.variant }
    : { model: selection.model };
  return chainLastSelectedPreference(() =>
    trpcClient.modelPreferences.setLastSelected.mutate(payload)
  );
}

/** Clear the canonical last-selected model preference through the shared queue. */
export function clearLastSelectedPreference(): Promise<LastSelectedMutationResult> {
  return chainLastSelectedPreference(() => trpcClient.modelPreferences.clearLastSelected.mutate());
}
