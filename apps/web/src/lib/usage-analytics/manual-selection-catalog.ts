import 'server-only';

import { inArray } from 'drizzle-orm';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { KILO_EMBEDDING_MODEL_ALIASES } from '@kilocode/web-shared/lib/ai-gateway/embeddings/kilo-embedding-models';
import { openRouterEmbeddingModelsMetadataSource as embeddings } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  openRouterGatewayModelsSource as openRouter,
  vercelGatewayModelsSource as vercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { openRouterTranscriptionModelsMetadataSource as transcription } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { isOpenRouterSystemOneOutput } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/output-modalities';
import {
  getVercelModelIdOverrides,
  getVercelModelIdsWithAliases,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { TYPESAFE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/typesafe/schemas';
import { createCachedFetch, readCachedWithSource } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const CATALOG_TTL_MS = 60_000;

export function createManualNonChatModelIdsLoader(now: () => number = Date.now) {
  // The helper owns the TTL. Invalidate its last success on failure so backoff
  // cannot replay expired IDs, without checking a second, earlier deadline.
  let current: readonly string[] | null = null;
  const get = createCachedFetch<readonly string[] | null>(
    async () => {
      const ids = await readManualNonChatModelIds();
      if (!ids?.length) throw new Error('No usable model inventory for the Manual estimate');
      current = ids;
      return ids;
    },
    CATALOG_TTL_MS,
    null,
    {
      name: 'manualNonChatModelIds',
      now,
      onRefreshFailure: () => {
        current = null;
      },
    }
  );

  return async () => {
    const ids = await get();
    return ids === current ? ids : null;
  };
}

export const loadManualNonChatModelIds = createManualNonChatModelIdsLoader();

/**
 * Read the four inventories in one snapshot. The refresh job retains the previous valid
 * row on failure. As in readStoredMetadata, age alone does not invalidate it. Never fetch
 * providers from a report or mistake a missing inventory for an unlisted model.
 */
async function readManualNonChatModelIds(): Promise<readonly string[] | null> {
  try {
    const [rows, overrides] = await Promise.all([
      readDb
        .select({ url: ai_gateway_metadata_cache.url, data: ai_gateway_metadata_cache.data })
        .from(ai_gateway_metadata_cache)
        .where(
          inArray(ai_gateway_metadata_cache.url, [
            embeddings.url,
            transcription.url,
            openRouter.url,
            vercel.url,
          ])
        ),
      readCachedWithSource(getVercelModelIdOverrides),
    ]);
    if (overrides.coldDefault) return null;
    const cached = new Map(rows.map(row => [row.url, row.data]));
    const routerModels = openRouter.parse(cached.get(openRouter.url)).data;
    const vercelModels = vercel.parse(cached.get(vercel.url)).data;
    // The gateway parsers tolerate unknown optional fields. A whole inventory without
    // a usable output/type signal cannot tell us which models to exclude.
    if (
      !routerModels.some(
        m =>
          m.architecture?.output_modalities.some(output => output.trim().length > 0) ||
          m.type === 'evaluation'
      ) ||
      !vercelModels.some(m => m.type)
    )
      return null;
    const embeddingModels = embeddings.parse(cached.get(embeddings.url)).data;
    const audioModels = transcription.parse(cached.get(transcription.url)).data;
    if (
      [...embeddingModels, ...audioModels, ...routerModels, ...vercelModels].some(m => !m.id.trim())
    )
      return null;
    const ids = new Set([...embeddingModels, ...audioModels].map(model => model.id));
    for (const model of routerModels) {
      if (
        model.type === 'evaluation' ||
        model.architecture?.output_modalities.some(isOpenRouterSystemOneOutput)
      ) {
        ids.add(model.id);
      }
    }
    const vercelIds = new Set<string>();
    for (const model of vercelModels) {
      if (model.type === 'embedding' || model.type === 'evaluation') vercelIds.add(model.id);
    }
    for (const id of getVercelModelIdsWithAliases(vercelIds, overrides.value)) ids.add(id);
    for (const [alias, target] of Object.entries(KILO_EMBEDDING_MODEL_ALIASES)) {
      if (ids.has(target)) ids.add(alias);
    }
    if (ids.has(TYPESAFE_MODEL)) ids.add('jev-1.13');
    return [...ids];
  } catch {
    // The cache logs the failure. Do not include provider payloads or database details.
    throw new Error('Stored model inventory could not be read or parsed');
  }
}
