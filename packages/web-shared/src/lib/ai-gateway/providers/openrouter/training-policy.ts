import { modelsByProvider } from '@kilocode/db/schema';
import { OpenRouterTrainingRestrictions } from '@kilocode/db/schema-types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { desc, sql } from 'drizzle-orm';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

// Read just the routing index published atomically with the provider cards. Older snapshots
// have no overrides and have not relaxed any training flags.
export const TRAINING_POLICY_TTL_MS = 30_000;
const getRestrictedOpenRouterModels = createCachedFetch<ReadonlySet<string> | null>(
  async () => {
    try {
      const [row] = await readDb
        .select({ ids: sql<unknown>`${modelsByProvider.data} -> 'openRouterDenyDataCollection'` })
        .from(modelsByProvider)
        .orderBy(desc(modelsByProvider.id))
        .limit(1);
      const restrictions = OpenRouterTrainingRestrictions.parse(row?.ids ?? []);
      return new Set(restrictions.map(({ id }) => id.toLowerCase()));
    } catch {
      // Returning null instead of throwing prevents the cache from reusing a stale allow decision.
      warnExceptInTest('OpenRouter training policy unavailable; denying data collection');
      return null;
    }
  },
  TRAINING_POLICY_TTL_MS,
  null,
  { name: 'restrictedOpenRouterModels' }
);

/** Apply after model rewrites and provider selection, including on retries and user gateway keys.
 * A cold or stale fallback must not send an unrestricted request for a model we advertise as safe. */
export async function withOpenRouterTrainingPolicy(
  model: string,
  preferences: OpenRouterProviderConfig | undefined
): Promise<OpenRouterProviderConfig | undefined> {
  if (preferences?.data_collection === 'deny') return preferences;
  const restricted = await getRestrictedOpenRouterModels();
  if (restricted && !restricted.has(model.trim().toLowerCase())) return preferences;
  return { ...preferences, data_collection: 'deny' };
}
