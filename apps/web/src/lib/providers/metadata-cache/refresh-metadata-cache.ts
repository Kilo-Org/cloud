import 'server-only';

import pLimit from 'p-limit';
import { inArray, sql } from 'drizzle-orm';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  fetchMetadata,
  readStoredMetadata,
  type MetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/metadata-cache';
import {
  openRouterModelsMetadataSource,
  openRouterTranscriptionModelsMetadataSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { openRouterEmbeddingModelsMetadataSource } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { openAiServedModelsMetadataSource } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/served-models';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { serverSecretFromSts } from '@kilocode/web-shared/lib/server-secret';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  gatewayModelEndpointsSource,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { openRouterProvidersSource } from '@/lib/providers/openrouter/sync-providers';
import { openRouterZdrSource } from '@/lib/providers/openrouter/endpoint-retention';
import { openRouterProviderModelsSource } from '@/lib/providers/openrouter/fetch-provider-models';
import {
  invalidateModelsDevPricingCatalogCache,
  modelsDevCatalogSource,
  modelsDevPricingSource,
} from '@/lib/providers/direct-byok/models-dev';
import {
  invalidateModelsDevCanonicalIdIndexCache,
  invalidateModelsDevCatalogCache,
  invalidateModelsDevProviderSummariesCache,
} from '@/lib/byok/private-provider-models-dev';
import { directByokMetadataSources } from '@/lib/providers/direct-byok/sync-direct-byok';
import { parseIsoTimestamp } from '@/lib/providers/sync-state';

const SOURCE_CONCURRENCY = 4;
const PROVIDER_MODELS_CONCURRENCY = 3;
const MODEL_ENDPOINTS_CONCURRENCY_PER_GATEWAY = 8;
const REFRESH_BUDGET_MS = 180_000;
const ESCAPED_NUL_PATTERN = /(?:^|[^\\])(?:\\\\)*\\u0000/;
const MAX_UPSERT_BATCH_ROWS = 50;
const MAX_UPSERT_BATCH_BYTES = 2 * 1024 * 1024;
export const METADATA_CACHE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const MAX_LOGGED_STALE_ENTRIES = 10;

const GATEWAY_MODEL_LISTS = [
  { gateway: OPENROUTER, modelsSource: openRouterGatewayModelsSource },
  { gateway: VERCEL_AI_GATEWAY, modelsSource: vercelGatewayModelsSource },
];

type StaleMetadataEntry = {
  url: string;
  updatedAt: Date | null;
};

type ModelEndpointsGroup = {
  sources: MetadataSource<unknown>[];
};

type RefreshedMetadataEntry = {
  url: string;
  data: unknown;
  payloadBytes: number;
};

function catalogSources(): MetadataSource<unknown>[] {
  const sources: MetadataSource<unknown>[] = [
    openRouterModelsMetadataSource,
    openRouterTranscriptionModelsMetadataSource,
    openRouterEmbeddingModelsMetadataSource,
    openRouterGatewayModelsSource,
    vercelGatewayModelsSource,
    openRouterProvidersSource,
    openRouterZdrSource,
    modelsDevCatalogSource,
    ...directByokMetadataSources,
  ];
  if (
    serverSecretFromSts('OPENAI_CHATGPT_API_KEY') ||
    getEnvVariable('OPENAI_CHATGPT_API_KEY').trim()
  ) {
    sources.push(openAiServedModelsMetadataSource);
  }
  return [...new Map(sources.map(source => [source.url, source])).values()];
}

async function readUpdatedAtByUrl(urls: string[]): Promise<Map<string, Date | null>> {
  if (urls.length === 0) return new Map();
  const rows = await db
    .select({
      url: ai_gateway_metadata_cache.url,
      updated_at: ai_gateway_metadata_cache.updated_at,
    })
    .from(ai_gateway_metadata_cache)
    .where(inArray(ai_gateway_metadata_cache.url, urls));
  return new Map(rows.map(row => [row.url, parseIsoTimestamp(row.updated_at)]));
}

async function orderOldestFirst<T extends MetadataSource<unknown>>(sources: T[]): Promise<T[]> {
  const updatedAtByUrl = await readUpdatedAtByUrl(sources.map(source => source.url));
  const updatedAtMs = (source: T) =>
    updatedAtByUrl.get(source.url)?.getTime() ?? Number.NEGATIVE_INFINITY;
  return sources.toSorted((a, b) => updatedAtMs(a) - updatedAtMs(b));
}

async function refreshSource(
  source: MetadataSource<unknown>,
  signal: AbortSignal
): Promise<RefreshedMetadataEntry | null> {
  if (signal.aborted) return null;
  try {
    const { raw } = await fetchMetadata(source, { signal });
    const serialized = JSON.stringify(raw);
    // jsonb rejects NUL characters, so such a payload would fail the write on every run.
    if (ESCAPED_NUL_PATTERN.test(serialized)) {
      console.error(
        `[refresh-metadata-cache] ${source.url} returned a NUL character, which jsonb cannot store`
      );
      return null;
    }
    return { url: source.url, data: raw, payloadBytes: Buffer.byteLength(serialized) };
  } catch {
    console.error(`[refresh-metadata-cache] refreshing ${source.url} failed`);
    return null;
  }
}

function batchRefreshedEntries(entries: RefreshedMetadataEntry[]): RefreshedMetadataEntry[][] {
  const byUrl = new Map(entries.map(entry => [entry.url, entry]));
  const sorted = [...byUrl.values()].sort((a, b) => a.url.localeCompare(b.url));
  const batches: RefreshedMetadataEntry[][] = [];
  let batch: RefreshedMetadataEntry[] = [];
  let batchBytes = 0;
  for (const entry of sorted) {
    if (
      batch.length > 0 &&
      (batch.length >= MAX_UPSERT_BATCH_ROWS ||
        batchBytes + entry.payloadBytes > MAX_UPSERT_BATCH_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(entry);
    batchBytes += entry.payloadBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

async function writeMetadataBatch(batch: RefreshedMetadataEntry[]): Promise<void> {
  if (batch.length === 0) return;
  await db
    .insert(ai_gateway_metadata_cache)
    .values(batch.map(entry => ({ url: entry.url, data: entry.data })))
    .onConflictDoUpdate({
      target: ai_gateway_metadata_cache.url,
      // Keeping the stored value when it is unchanged reuses its TOAST data instead of rewriting
      // the whole catalog, which cuts the write-ahead log of a typical run from ~19 MB to ~50 kB.
      set: {
        data: sql`case when ${ai_gateway_metadata_cache.data} = excluded.data then ${ai_gateway_metadata_cache.data} else excluded.data end`,
        updated_at: sql`now()`,
      },
    });
  if (batch.some(entry => entry.url === modelsDevCatalogSource.url)) {
    invalidateModelsDevCatalogCache();
    invalidateModelsDevProviderSummariesCache();
    invalidateModelsDevCanonicalIdIndexCache();
  }
  if (batch.some(entry => entry.url === modelsDevPricingSource.url)) {
    invalidateModelsDevPricingCatalogCache();
  }
}

// Settle every task before rethrowing a write failure, so no queued write outlives the run.
async function settleAll<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  const writeFailure = results.find(result => result.status === 'rejected');
  if (writeFailure) throw writeFailure.reason;
  return results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
}

async function refreshSources(
  sources: MetadataSource<unknown>[],
  concurrency: number,
  signal: AbortSignal
): Promise<string[]> {
  const limit = pLimit(concurrency);
  const ordered = await orderOldestFirst(sources);
  const refreshed = await settleAll(
    ordered.map(source => limit(() => refreshSource(source, signal)))
  );
  const entries = refreshed.filter((entry): entry is RefreshedMetadataEntry => entry !== null);
  await settleAll(batchRefreshedEntries(entries).map(batch => writeMetadataBatch(batch)));
  return ordered.filter((_source, index) => refreshed[index] === null).map(source => source.url);
}

async function readModelEndpointsGroups(): Promise<ModelEndpointsGroup[]> {
  return Promise.all(
    GATEWAY_MODEL_LISTS.map(async ({ gateway, modelsSource }) => {
      const models = await readStoredMetadata(modelsSource, db);
      return {
        sources: (models?.data ?? []).map(model => gatewayModelEndpointsSource(gateway, model.id)),
      };
    })
  );
}

// Starts endpoint fetches from the stored gateway lists without writing them, so they can overlap
// catalog and provider-model refreshes. Results are committed only after those refreshes succeed.
function createModelEndpointsSpeculation(signal: AbortSignal) {
  const states = GATEWAY_MODEL_LISTS.map(() => {
    const limit = pLimit(MODEL_ENDPOINTS_CONCURRENCY_PER_GATEWAY);
    const started = new Map<string, Promise<RefreshedMetadataEntry | null>>();
    const schedule = (source: MetadataSource<unknown>) => {
      if (started.has(source.url)) return;
      started.set(
        source.url,
        limit(() => refreshSource(source, signal))
      );
    };
    return { started, schedule };
  });

  const settle = async () => {
    await Promise.allSettled(states.flatMap(state => [...state.started.values()]));
  };

  const start = async () => {
    try {
      const groups = await readModelEndpointsGroups();
      await settleAll(
        groups.map(async (group, index) => {
          const state = states[index];
          for (const source of await orderOldestFirst(group.sources)) {
            state.schedule(source);
          }
        })
      );
    } catch (error) {
      await settle();
      throw error;
    }
  };

  const refreshCurrent = (groups: ModelEndpointsGroup[]) =>
    settleAll(
      groups.map(async (group, index) => {
        const state = states[index];
        const newSources = group.sources.filter(source => !state.started.has(source.url));
        for (const source of await orderOldestFirst(newSources)) {
          state.schedule(source);
        }
        const startedEntries = [...state.started.entries()];
        const results = await settleAll(startedEntries.map(([, result]) => result));
        const resultByUrl = new Map(
          startedEntries.map(([url], resultIndex) => [url, results[resultIndex]])
        );
        const entries = group.sources.flatMap(source => {
          const result = resultByUrl.get(source.url);
          return result ? [result] : [];
        });
        const failedUrls = group.sources
          .filter(source => resultByUrl.get(source.url) === null)
          .map(source => source.url);
        await settleAll(batchRefreshedEntries(entries).map(batch => writeMetadataBatch(batch)));
        return { group, failedUrls };
      })
    );

  return { start, refreshCurrent, settle };
}

async function findStaleEntries(failedUrls: string[], now: Date): Promise<StaleMetadataEntry[]> {
  const updatedAtByUrl = await readUpdatedAtByUrl(failedUrls);
  return failedUrls
    .map(url => ({ url, updatedAt: updatedAtByUrl.get(url) ?? null }))
    .filter(
      entry =>
        entry.updatedAt === null ||
        now.getTime() - entry.updatedAt.getTime() >= METADATA_CACHE_STALE_AFTER_MS
    );
}

// sync-providers fetches a model's endpoints live until they are first stored, and new models
// appear often, so a failed first fetch is not stale: it would otherwise warn on a single error.
async function findStaleModelEndpointsEntries(
  failedUrls: string[],
  now: Date
): Promise<StaleMetadataEntry[]> {
  const entries = await findStaleEntries(failedUrls, now);
  return entries.filter(entry => entry.updatedAt !== null);
}

function warnAboutStaleEntries(staleEntries: StaleMetadataEntry[]) {
  if (staleEntries.length === 0) return;
  const listed = staleEntries
    .slice(0, MAX_LOGGED_STALE_ENTRIES)
    .map(entry => `${entry.url} (last updated ${entry.updatedAt?.toISOString() ?? 'never'})`);
  const remaining = staleEntries.length - listed.length;
  const sources = staleEntries.length === 1 ? '1 source' : `${staleEntries.length} sources`;
  console.warn(
    `[refresh-metadata-cache] ${sources} failed to refresh and more than a day out of date: ${listed.join(', ')}${remaining > 0 ? `, and ${remaining} more` : ''}`
  );
}

export type StaleMetadataCacheSources = {
  count: number;
  oldestUpdatedAt: Date | null;
  sources: StaleMetadataEntry[];
};

// Rows of sources the refresh no longer fetches, such as the endpoints of a removed model, are
// never updated again, so staleness is only reported for sources the next refresh will fetch.
// Like the refresh, a catalog or provider-models source without a row is stale, but a model's
// endpoints source without one is not.
async function currentSourceUrls() {
  const providers = (await readStoredMetadata(openRouterProvidersSource, db)) ?? [];
  const groups = await readModelEndpointsGroups();
  return {
    required: [
      ...catalogSources().map(source => source.url),
      ...providers.map(provider => openRouterProviderModelsSource(provider.name).url),
    ],
    optional: groups.flatMap(group => group.sources.map(source => source.url)),
  };
}

export async function findStaleMetadataCacheSources(
  now: Date,
  limit: number
): Promise<StaleMetadataCacheSources> {
  const [rows, current] = await Promise.all([
    db
      .select({
        url: ai_gateway_metadata_cache.url,
        updated_at: ai_gateway_metadata_cache.updated_at,
      })
      .from(ai_gateway_metadata_cache),
    currentSourceUrls(),
  ]);
  const updatedAtByUrl = new Map(rows.map(row => [row.url, parseIsoTimestamp(row.updated_at)]));
  const isStale = (updatedAt: Date | null | undefined) =>
    !updatedAt || now.getTime() - updatedAt.getTime() >= METADATA_CACHE_STALE_AFTER_MS;

  const stale: StaleMetadataEntry[] = [
    ...current.required.map(url => ({ url, updatedAt: updatedAtByUrl.get(url) ?? null })),
    ...current.optional.flatMap(url => {
      const updatedAt = updatedAtByUrl.get(url);
      return updatedAt ? [{ url, updatedAt }] : [];
    }),
  ]
    .filter(entry => isStale(entry.updatedAt))
    .toSorted(
      (a, b) =>
        (a.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
          (b.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY) || a.url.localeCompare(b.url)
    );
  return {
    count: stale.length,
    oldestUpdatedAt: stale.find(entry => entry.updatedAt)?.updatedAt ?? null,
    sources: stale.slice(0, limit),
  };
}

export async function refreshMetadataCache() {
  const budget = AbortSignal.timeout(REFRESH_BUDGET_MS);
  const sources = catalogSources();
  const modelEndpoints = createModelEndpointsSpeculation(budget);

  try {
    // Fetch only: scheduling returns while the requests continue during the catalog refresh.
    await modelEndpoints.start();
    const failedUrls = await refreshSources(sources, SOURCE_CONCURRENCY, budget);

    const providers = (await readStoredMetadata(openRouterProvidersSource, db)) ?? [];
    const providerModelsSources = providers.map(provider =>
      openRouterProviderModelsSource(provider.name)
    );
    failedUrls.push(
      ...(await refreshSources(providerModelsSources, PROVIDER_MODELS_CONCURRENCY, budget))
    );

    const modelEndpointsResults = await modelEndpoints.refreshCurrent(
      await readModelEndpointsGroups()
    );

    const now = new Date();
    const staleModelEndpointsEntries = await Promise.all(
      modelEndpointsResults.map(result => findStaleModelEndpointsEntries(result.failedUrls, now))
    );
    const staleEntries = [
      ...(await findStaleEntries(failedUrls, now)),
      ...staleModelEndpointsEntries.flat(),
    ];
    warnAboutStaleEntries(staleEntries);

    const sum = (counts: number[]) => counts.reduce((total, count) => total + count, 0);
    return {
      source_count:
        sources.length +
        providerModelsSources.length +
        sum(modelEndpointsResults.map(result => result.group.sources.length)),
      failed_count:
        failedUrls.length + sum(modelEndpointsResults.map(result => result.failedUrls.length)),
      stale_count: staleEntries.length,
    };
  } catch (error) {
    await modelEndpoints.settle();
    throw error;
  }
}
