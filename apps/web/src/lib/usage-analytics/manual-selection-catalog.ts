import 'server-only';

import { inArray, sql } from 'drizzle-orm';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { KILO_EMBEDDING_MODEL_ALIASES } from '@kilocode/web-shared/lib/ai-gateway/embeddings/kilo-embedding-models';
import { openRouterEmbeddingModelsMetadataSource as embeddings } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import {
  openRouterGatewayModelsSource as openRouter,
  vercelGatewayModelsSource as vercel,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { openRouterTranscriptionModelsMetadataSource as transcription } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { isOpenRouterSystemOneOutput } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/output-modalities';
import { TYPESAFE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/typesafe/schemas';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

const CATALOG_TTL_MS = 60_000;
const CATALOG_WAIT_MS = 1_000;

export function remainingCatalogStatementMs(deadline: number, now: number): number {
  const remaining = Math.floor(deadline - now);
  if (remaining <= 0) throw new Error('Model inventory read timed out');
  return Math.min(750, remaining);
}

export function createManualNonChatModelIdsLoader(
  now: () => number = Date.now,
  read: () => Promise<readonly string[] | null> = readManualNonChatModelIds,
  waitMs = CATALOG_WAIT_MS
) {
  // The helper owns the TTL. Invalidate its last success on failure so backoff
  // cannot replay expired IDs, without checking a second, earlier deadline.
  let current: readonly string[] | null = null;
  let active = false;
  const get = createCachedFetch<readonly string[] | null>(
    async () => {
      if (active) throw new Error('Previous model inventory read is still pending');
      active = true;
      const pending = Promise.resolve()
        .then(read)
        .finally(() => {
          active = false;
        });
      let timer: ReturnType<typeof setTimeout> | undefined;
      let ids: readonly string[] | null;
      try {
        ids = await Promise.race([
          pending,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Model inventory read timed out')), waitMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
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
    const deadline = performance.now() + CATALOG_WAIT_MS;
    const rows = await readDb.transaction(async tx => {
      const setRemainingTimeout = async () => {
        const remaining = remainingCatalogStatementMs(deadline, performance.now());
        await tx.execute(sql`SELECT set_config('statement_timeout', ${String(remaining)}, true)`);
      };
      await setRemainingTimeout();
      const rows = await tx
        .select({ url: ai_gateway_metadata_cache.url, data: ai_gateway_metadata_cache.data })
        .from(ai_gateway_metadata_cache)
        .where(
          inArray(ai_gateway_metadata_cache.url, [
            embeddings.url,
            transcription.url,
            openRouter.url,
            vercel.url,
          ])
        );
      return rows;
    });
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
    for (const id of vercelIds) ids.add(id);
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
