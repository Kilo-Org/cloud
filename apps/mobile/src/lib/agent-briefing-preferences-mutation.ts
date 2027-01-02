import { type QueryClient, type QueryKey } from '@tanstack/react-query';

import { type BriefingPreferences } from '@/lib/agent-briefing';
import { BRIEFING_PREFERENCES_GENERATION_KEY } from '@/lib/agent-briefing-preferences-key';
import {
  isLatestMutationGeneration,
  nextMutationGeneration,
} from '@/lib/hooks/mutation-generations';

export function snapshotBriefingPreferences(client: QueryClient, queryKey: QueryKey) {
  const generation = nextMutationGeneration(BRIEFING_PREFERENCES_GENERATION_KEY);
  const previous = client.getQueriesData<BriefingPreferences>({ queryKey });
  return { previous, generation };
}

export function isCurrentBriefingPreferencesMutation(context: { generation: number } | undefined) {
  return (
    context === undefined ||
    isLatestMutationGeneration(BRIEFING_PREFERENCES_GENERATION_KEY, context.generation)
  );
}

export function rollbackBriefingPreferences(
  client: QueryClient,
  context: ReturnType<typeof snapshotBriefingPreferences> | undefined
): void {
  if (!context || !isCurrentBriefingPreferencesMutation(context)) {
    return;
  }
  for (const [key, value] of context.previous) {
    client.setQueryData(key, value);
  }
}
