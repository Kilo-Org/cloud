import { modelsByProvider } from '@kilocode/db/schema';
import {
  NormalizedOpenRouterResponse,
  OpenRouterTrainingRestrictions,
} from '@kilocode/db/schema-types';
import { isOpenRouterFreeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { untilAborted } from '@kilocode/web-shared/lib/until-aborted';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { desc, sql } from 'drizzle-orm';
import {
  isDataCollectionExplicitlyDisallowed,
  type OpenRouterProviderConfig,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export const TRAINING_POLICY_TTL_MS = 30_000;
const POLICY_REFRESH_TIMEOUT_MS = 1_500;

type TrainingPolicy = {
  /** Null when the policy could not be read. */
  restrictedModels: ReadonlySet<string> | null;
  provisionalProviders: readonly string[];
};

// Read just the routing rules published atomically with the provider cards. Older snapshots
// have no overrides and have not relaxed any training flags.
async function readTrainingPolicy() {
  const [row] = await readDb
    .select({
      restrictions: sql<unknown>`${modelsByProvider.data} -> 'openRouterDenyDataCollection'`,
      provisional: sql<unknown>`${modelsByProvider.data} -> 'openRouterProvisionalProviders'`,
    })
    .from(modelsByProvider)
    .orderBy(desc(modelsByProvider.id))
    .limit(1);
  const restrictions = OpenRouterTrainingRestrictions.parse(row?.restrictions ?? []);
  return {
    restrictedModels: new Set(restrictions.map(({ id }) => id.toLowerCase())),
    provisionalProviders:
      NormalizedOpenRouterResponse.shape.openRouterProvisionalProviders.parse(
        row?.provisional ?? undefined
      ) ?? [],
  };
}

let lastProvisionalProviders: readonly string[] = [];

const getTrainingPolicy = createCachedFetch<TrainingPolicy>(
  async () => {
    try {
      // Bound both attempts together so a stalled replica cannot block every OpenRouter request.
      const deadline = AbortSignal.timeout(POLICY_REFRESH_TIMEOUT_MS);
      const policy = await untilAborted(
        readTrainingPolicy().catch(() => {
          deadline.throwIfAborted();
          return readTrainingPolicy();
        }),
        deadline
      );
      lastProvisionalProviders = policy.provisionalProviders;
      return policy;
    } catch {
      // Returning a value instead of throwing prevents the cache from reusing a stale allow
      // decision. A stale provisional list is still safer than none.
      warnExceptInTest('OpenRouter training policy unavailable; denying data collection');
      return { restrictedModels: null, provisionalProviders: lastProvisionalProviders };
    }
  },
  TRAINING_POLICY_TTL_MS,
  { restrictedModels: null, provisionalProviders: [] },
  { name: 'openRouterTrainingPolicy' }
);

/** Apply after model rewrites and provider selection, including on retries and user gateway keys.
 * A cold or stale fallback must not send an unrestricted request for a model we advertise as safe.
 * Pass `callerPreferences` when `preferences` are overrides that do not include the caller's own. */
export async function withOpenRouterTrainingPolicy(
  providerType: ProviderType,
  model: string,
  preferences: OpenRouterProviderConfig | undefined,
  callerPreferences: Pick<
    OpenRouterProviderConfig,
    'data_collection' | 'zdr' | 'ignore'
  > = preferences ?? {}
): Promise<OpenRouterProviderConfig | undefined> {
  // Match the managed route, not the hostname. For custom LLMs the admin's
  // extra_body.provider.data_collection takes precedence. If there's enough demand for
  // a Contributor endpoint, offer it as an opt-in public custom LLM with its own model ID.
  if (providerType !== 'openrouter') return preferences;
  const { restrictedModels, provisionalProviders } = await getTrainingPolicy();
  const effective = preferences ?? callerPreferences;
  // OpenRouter's `data_collection: 'deny'` still routes to provisional providers, and requests
  // reject the guardrail option `allow_provisional_providers`.
  const result =
    provisionalProviders.length > 0 && isDataCollectionExplicitlyDisallowed(effective)
      ? {
          ...preferences,
          ignore: [...new Set([...(effective.ignore ?? []), ...provisionalProviders])],
        }
      : preferences;
  if (result?.data_collection === 'deny') return result;
  const id = model.trim().toLowerCase();
  // Free offerings never qualify for a relaxed training warning. On a read failure, keep
  // their existing preferences rather than making training-only free routes unreachable.
  const deny = restrictedModels?.has(id) ?? !isOpenRouterFreeModelId(id);
  return deny ? { ...result, data_collection: 'deny' } : result;
}
