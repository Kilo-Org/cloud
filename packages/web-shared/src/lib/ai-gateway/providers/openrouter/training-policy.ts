import { modelsByProvider } from '@kilocode/db/schema';
import { OpenRouterTrainingRestrictions } from '@kilocode/db/schema-types';
import { isOpenRouterFreeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { desc, sql } from 'drizzle-orm';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export const TRAINING_POLICY_TTL_MS = 30_000;
const POLICY_REFRESH_TIMEOUT_MS = 1_500;

// Read just the routing index published atomically with the provider cards. Older snapshots
// have no overrides and have not relaxed any training flags.
async function readTrainingRestrictions() {
  const [row] = await readDb
    .select({ ids: sql<unknown>`${modelsByProvider.data} -> 'openRouterDenyDataCollection'` })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  return OpenRouterTrainingRestrictions.parse(row?.ids ?? []);
}

const getRestrictedOpenRouterModels = createCachedFetch<ReadonlySet<string> | null>(
  async () => {
    try {
      // Bound both attempts together so a stalled replica cannot block every OpenRouter request.
      const deadline = AbortSignal.timeout(POLICY_REFRESH_TIMEOUT_MS);
      const restrictions = await untilAborted(
        readTrainingRestrictions().catch(() => {
          deadline.throwIfAborted();
          return readTrainingRestrictions();
        }),
        deadline
      );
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
  providerType: ProviderType,
  model: string,
  preferences: OpenRouterProviderConfig | undefined
): Promise<OpenRouterProviderConfig | undefined> {
  // Match the managed route, not the hostname. For custom LLMs the admin's
  // extra_body.provider.data_collection takes precedence. If there's enough demand for
  // a Contributor endpoint, offer it as an opt-in public custom LLM with its own model ID.
  if (providerType !== 'openrouter' || preferences?.data_collection === 'deny') return preferences;
  const restricted = await getRestrictedOpenRouterModels();
  const id = model.trim().toLowerCase();
  // Free offerings never qualify for a relaxed training warning. On a read failure, keep
  // their existing preferences rather than making training-only free routes unreachable.
  const deny = restricted?.has(id) ?? !isOpenRouterFreeModelId(id);
  return deny ? { ...preferences, data_collection: 'deny' } : preferences;
}
