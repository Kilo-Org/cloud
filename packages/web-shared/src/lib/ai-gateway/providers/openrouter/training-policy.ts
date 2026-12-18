import { modelsByProvider } from '@kilocode/db/schema';
import { OpenRouterTrainingRestrictions } from '@kilocode/db/schema-types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { desc, sql } from 'drizzle-orm';
import { z } from 'zod';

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
export async function enforceOpenRouterTrainingPolicy(body: object): Promise<object> {
  const model = body instanceof FormData ? body.get('model') : 'model' in body ? body.model : null;
  if (typeof model !== 'string') return body;
  const restricted = await getRestrictedOpenRouterModels();
  if (restricted && !restricted.has(model.trim().toLowerCase())) return body;

  if (body instanceof FormData) {
    // Transcription multipart preferences are encoded as JSON by the gateway.
    const raw = body.get('provider');
    const provider = typeof raw === 'string' ? z.looseObject({}).parse(JSON.parse(raw)) : {};
    body.set('provider', JSON.stringify({ ...provider, data_collection: 'deny' }));
    return body;
  }
  const provider = 'provider' in body && typeof body.provider === 'object' ? body.provider : {};
  return { ...body, provider: { ...provider, data_collection: 'deny' } };
}
