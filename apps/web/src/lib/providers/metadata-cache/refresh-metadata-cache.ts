import 'server-only';

import pLimit from 'p-limit';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { ai_gateway_metadata_cache } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getRedisClient } from '@kilocode/web-shared/lib/redis';
import { METADATA_CACHE_VALIDATORS_REDIS_KEY } from '@kilocode/web-shared/lib/redis-keys';
import {
  fetchMetadata,
  readStoredMetadata,
  type ConditionalMetadataFetchResult,
  type MetadataSource,
  type MetadataValidators,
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
import {
  invalidateProviderSlugsCache,
  openRouterProvidersSource,
} from '@/lib/providers/openrouter/sync-providers';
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
const CRON_INTERVAL_MS = 5 * 60 * 1000;
// Matches the cron route's max duration, which leaves one minute after the fetch budget for
// committing results and persisting validators.
const MAX_RUN_DURATION_MS = 4 * 60 * 1000;
const FRESHNESS_MARGIN_MS = 30 * 1000;
const ESCAPED_NUL_PATTERN = /(?:^|[^\\])(?:\\\\)*\\u0000/;
const MAX_UPSERT_BATCH_ROWS = 50;
const MAX_UPSERT_BATCH_BYTES = 2 * 1024 * 1024;
export const METADATA_CACHE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
// A run can commit rows after its fetch budget expires, so rows written near the previous run's
// end must not stay fresh into the next tick. Keep a margin below the cron interval minus the max
// run duration so every row from the previous tick is due again.
export const METADATA_CACHE_FRESH_FOR_MS =
  CRON_INTERVAL_MS - MAX_RUN_DURATION_MS - FRESHNESS_MARGIN_MS;
const MAX_LOGGED_STALE_ENTRIES = 10;
const VALIDATOR_SNAPSHOT_TTL_SECONDS = 24 * 60 * 60;
const MAX_VALIDATOR_ENTRIES = 1000;
const MAX_VALIDATOR_ENTRY_BYTES = 2048;
const MAX_VALIDATOR_SNAPSHOT_BYTES = 512 * 1024;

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
  validators: MetadataValidators;
};

type ValidatorEntry = {
  version: string;
} & MetadataValidators;

type ScheduledSource = {
  source: MetadataSource<unknown>;
  version: string | null;
  updatedAt: Date | null;
};

type SourceFetchResult =
  | { status: 'updated'; entry: RefreshedMetadataEntry }
  | {
      status: 'notModified';
      source: MetadataSource<unknown>;
      version: string;
      validators: MetadataValidators;
    }
  | { status: 'failed'; url: string };

type RefreshOptions = {
  skipFresh?: boolean;
};

type SelectionOptions = {
  skipFresh: boolean;
  nowMs: number;
  validators: ValidatorSnapshot;
};

function hasValidators(validators: MetadataValidators | undefined): boolean {
  return Boolean(validators?.etag || validators?.lastModified);
}

function pickValidators(validators: MetadataValidators | undefined): MetadataValidators {
  return {
    ...(validators?.etag ? { etag: validators.etag } : {}),
    ...(validators?.lastModified ? { lastModified: validators.lastModified } : {}),
  };
}

function parseValidatorSnapshot(raw: string): Map<string, ValidatorEntry> {
  const entries = new Map<string, ValidatorEntry>();
  if (raw.length > MAX_VALIDATOR_SNAPSHOT_BYTES) return entries;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return entries;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return entries;
  for (const [url, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (entries.size >= MAX_VALIDATOR_ENTRIES) break;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.version !== 'string' || record.version.length === 0) continue;
    if (record.etag !== undefined && typeof record.etag !== 'string') continue;
    if (record.lastModified !== undefined && typeof record.lastModified !== 'string') continue;
    const validators = pickValidators({
      etag: typeof record.etag === 'string' ? record.etag : undefined,
      lastModified: typeof record.lastModified === 'string' ? record.lastModified : undefined,
    });
    if (!hasValidators(validators)) continue;
    const entry: ValidatorEntry = { version: record.version, ...validators };
    if (Buffer.byteLength(JSON.stringify({ [url]: entry })) > MAX_VALIDATOR_ENTRY_BYTES) continue;
    entries.set(url, entry);
  }
  return entries;
}

// A single bounded Redis snapshot of upstream validators, each bound to the updated_at version
// of the row it was captured from. Redis is only an optimization: every failure falls back to an
// unconditional refresh.
class ValidatorSnapshot {
  private entries = new Map<string, ValidatorEntry>();
  private currentUrls = new Set<string>();

  async load() {
    try {
      const redis = await getRedisClient();
      const raw = await redis.get<string>(METADATA_CACHE_VALIDATORS_REDIS_KEY);
      if (typeof raw === 'string') this.entries = parseValidatorSnapshot(raw);
    } catch {
      this.entries = new Map();
    }
  }

  get(url: string): ValidatorEntry | undefined {
    return this.entries.get(url);
  }

  set(url: string, version: string, validators: MetadataValidators) {
    const picked = pickValidators(validators);
    if (!hasValidators(picked)) {
      this.entries.delete(url);
      return;
    }
    const entry: ValidatorEntry = { version, ...picked };
    if (Buffer.byteLength(JSON.stringify({ [url]: entry })) > MAX_VALIDATOR_ENTRY_BYTES) {
      this.entries.delete(url);
      return;
    }
    this.entries.set(url, entry);
  }

  delete(url: string) {
    this.entries.delete(url);
  }

  markCurrent(url: string) {
    this.currentUrls.add(url);
  }

  async persist() {
    try {
      const bounded: Record<string, ValidatorEntry> = {};
      let count = 0;
      let totalBytes = 2;
      for (const [url, entry] of [...this.entries.entries()].sort(([a], [b]) =>
        a.localeCompare(b)
      )) {
        if (!this.currentUrls.has(url)) continue;
        if (count >= MAX_VALIDATOR_ENTRIES) break;
        const serializedEntry = JSON.stringify({ [url]: entry });
        const entryBytes = Buffer.byteLength(serializedEntry);
        if (entryBytes > MAX_VALIDATOR_ENTRY_BYTES) continue;
        const nextBytes = totalBytes + entryBytes + (count > 0 ? 1 : 0);
        if (nextBytes > MAX_VALIDATOR_SNAPSHOT_BYTES) break;
        bounded[url] = entry;
        count += 1;
        totalBytes = nextBytes;
      }
      const redis = await getRedisClient();
      await redis.set(METADATA_CACHE_VALIDATORS_REDIS_KEY, JSON.stringify(bounded), {
        ex: VALIDATOR_SNAPSHOT_TTL_SECONDS,
      });
    } catch {
      // The snapshot is an optimization; a failed write only means the next run fetches fully.
    }
  }
}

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

type StoredSourceVersion = {
  updatedAt: Date | null;
  version: string | null;
};

async function readStoredVersionsByUrl(urls: string[]): Promise<Map<string, StoredSourceVersion>> {
  if (urls.length === 0) return new Map();
  const rows = await db
    .select({
      url: ai_gateway_metadata_cache.url,
      updated_at: ai_gateway_metadata_cache.updated_at,
    })
    .from(ai_gateway_metadata_cache)
    .where(inArray(ai_gateway_metadata_cache.url, urls));
  return new Map(
    rows.map(row => [
      row.url,
      { updatedAt: parseIsoTimestamp(row.updated_at), version: row.updated_at },
    ])
  );
}

async function selectSourcesToRefresh(
  sources: MetadataSource<unknown>[],
  options: SelectionOptions & { markCurrent?: boolean }
): Promise<ScheduledSource[]> {
  const versions = await readStoredVersionsByUrl(sources.map(source => source.url));
  const due: ScheduledSource[] = [];
  for (const source of sources) {
    if (options.markCurrent !== false) options.validators.markCurrent(source.url);
    const stored = versions.get(source.url);
    const updatedAt = stored?.updatedAt ?? null;
    const version = stored?.version ?? null;
    const existing = options.validators.get(source.url);
    if (existing && (!version || updatedAt === null || existing.version !== version)) {
      options.validators.delete(source.url);
    }
    const isFresh =
      options.skipFresh &&
      updatedAt !== null &&
      options.nowMs - updatedAt.getTime() < METADATA_CACHE_FRESH_FOR_MS;
    if (isFresh) continue;
    due.push({ source, version, updatedAt });
  }
  return due.toSorted(
    (a, b) =>
      (a.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY) -
      (b.updatedAt?.getTime() ?? Number.NEGATIVE_INFINITY)
  );
}

function buildRefreshedEntry(
  source: MetadataSource<unknown>,
  raw: unknown,
  validators: MetadataValidators
): SourceFetchResult {
  const serialized = JSON.stringify(raw);
  // jsonb rejects NUL characters, so such a payload would fail the write on every run.
  if (ESCAPED_NUL_PATTERN.test(serialized)) {
    console.error(
      `[refresh-metadata-cache] ${source.url} returned a NUL character, which jsonb cannot store`
    );
    return { status: 'failed', url: source.url };
  }
  return {
    status: 'updated',
    entry: {
      url: source.url,
      data: raw,
      payloadBytes: Buffer.byteLength(serialized),
      validators: pickValidators(validators),
    },
  };
}

function validatorsForStoredVersion(
  url: string,
  version: string | null,
  snapshot: ValidatorSnapshot
): MetadataValidators | undefined {
  if (!version) return undefined;
  const entry = snapshot.get(url);
  if (!entry || entry.version !== version) return undefined;
  const validators = pickValidators(entry);
  return hasValidators(validators) ? validators : undefined;
}

function isNotModifiedResponse(
  response: ConditionalMetadataFetchResult<unknown>
): response is { notModified: true; validators: MetadataValidators } {
  return 'notModified' in response;
}

async function refreshSource(
  source: MetadataSource<unknown>,
  signal: AbortSignal,
  options: { version: string | null; validators: ValidatorSnapshot }
): Promise<SourceFetchResult> {
  if (signal.aborted) return { status: 'failed', url: source.url };
  const storedValidators = validatorsForStoredVersion(
    source.url,
    options.version,
    options.validators
  );
  try {
    const response = await fetchMetadata(source, {
      signal,
      validators: storedValidators ?? {},
    });
    if (isNotModifiedResponse(response)) {
      if (!storedValidators || !options.version) {
        options.validators.delete(source.url);
        return await refreshSource(source, signal, {
          version: null,
          validators: options.validators,
        });
      }
      return {
        status: 'notModified',
        source,
        version: options.version,
        validators: pickValidators(response.validators),
      };
    }
    return buildRefreshedEntry(source, response.raw, response.validators ?? {});
  } catch {
    console.error(`[refresh-metadata-cache] refreshing ${source.url} failed`);
    return { status: 'failed', url: source.url };
  }
}

async function applyNotModified(
  source: MetadataSource<unknown>,
  version: string,
  responseValidators: MetadataValidators,
  snapshot: ValidatorSnapshot
): Promise<'fresh' | 'retry'> {
  const [row] = await db
    .select({
      data: ai_gateway_metadata_cache.data,
      updated_at: ai_gateway_metadata_cache.updated_at,
    })
    .from(ai_gateway_metadata_cache)
    .where(eq(ai_gateway_metadata_cache.url, source.url))
    .limit(1);
  if (!row || row.updated_at !== version) {
    snapshot.delete(source.url);
    return 'retry';
  }
  try {
    source.parse(row.data);
  } catch {
    snapshot.delete(source.url);
    return 'retry';
  }
  const [updated] = await db
    .update(ai_gateway_metadata_cache)
    .set({ updated_at: sql`now()` })
    .where(
      and(
        eq(ai_gateway_metadata_cache.url, source.url),
        eq(ai_gateway_metadata_cache.updated_at, version)
      )
    )
    .returning({ updatedAt: ai_gateway_metadata_cache.updated_at });
  if (!updated) {
    const [current] = await db
      .select({
        data: ai_gateway_metadata_cache.data,
        updated_at: ai_gateway_metadata_cache.updated_at,
      })
      .from(ai_gateway_metadata_cache)
      .where(eq(ai_gateway_metadata_cache.url, source.url))
      .limit(1);
    snapshot.delete(source.url);
    if (current) {
      try {
        source.parse(current.data);
        return 'fresh';
      } catch {
        return 'retry';
      }
    }
    return 'retry';
  }
  const existing = snapshot.get(source.url);
  const existingValidators = existing ? pickValidators(existing) : {};
  snapshot.set(
    source.url,
    updated.updatedAt,
    hasValidators(responseValidators) ? responseValidators : existingValidators
  );
  return 'fresh';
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

async function writeMetadataBatch(
  batch: RefreshedMetadataEntry[],
  validators: ValidatorSnapshot
): Promise<void> {
  if (batch.length === 0) return;
  const written = await db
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
    })
    .returning({
      url: ai_gateway_metadata_cache.url,
      updatedAt: ai_gateway_metadata_cache.updated_at,
    });
  const versionByUrl = new Map(written.map(row => [row.url, row.updatedAt]));
  for (const entry of batch) {
    const version = versionByUrl.get(entry.url);
    if (version) validators.set(entry.url, version, entry.validators);
    else validators.delete(entry.url);
  }
  if (batch.some(entry => entry.url === modelsDevCatalogSource.url)) {
    invalidateModelsDevCatalogCache();
    invalidateModelsDevProviderSummariesCache();
    invalidateModelsDevCanonicalIdIndexCache();
  }
  if (batch.some(entry => entry.url === modelsDevPricingSource.url)) {
    invalidateModelsDevPricingCatalogCache();
  }
  if (batch.some(entry => entry.url === openRouterProvidersSource.url)) {
    invalidateProviderSlugsCache();
  }
}

// Settle every task before rethrowing a write failure, so no queued write outlives the run.
async function settleAll<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  const writeFailure = results.find(result => result.status === 'rejected');
  if (writeFailure) throw writeFailure.reason;
  return results.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []));
}

async function commitFetchResults(
  results: SourceFetchResult[],
  validators: ValidatorSnapshot,
  signal: AbortSignal
): Promise<string[]> {
  const failedUrls: string[] = [];
  const entries: RefreshedMetadataEntry[] = [];
  const retryResults: SourceFetchResult[] = [];
  const limit = pLimit(Math.max(SOURCE_CONCURRENCY, MODEL_ENDPOINTS_CONCURRENCY_PER_GATEWAY));
  await settleAll(
    results.map(result =>
      limit(async () => {
        if (result.status === 'failed') {
          failedUrls.push(result.url);
          return;
        }
        if (result.status === 'updated') {
          entries.push(result.entry);
          return;
        }
        const applied = await applyNotModified(
          result.source,
          result.version,
          result.validators,
          validators
        );
        if (applied === 'fresh') return;
        const retry = await refreshSource(result.source, signal, {
          version: null,
          validators,
        });
        retryResults.push(retry);
      })
    )
  );
  for (const result of retryResults) {
    if (result.status === 'updated') entries.push(result.entry);
    else if (result.status === 'failed') failedUrls.push(result.url);
    else failedUrls.push(result.source.url);
  }
  await settleAll(
    batchRefreshedEntries(entries).map(batch => writeMetadataBatch(batch, validators))
  );
  return failedUrls;
}

async function refreshSources(
  sources: MetadataSource<unknown>[],
  concurrency: number,
  signal: AbortSignal,
  options: SelectionOptions
): Promise<string[]> {
  const limit = pLimit(concurrency);
  const scheduled = await selectSourcesToRefresh(sources, options);
  const results = await settleAll(
    scheduled.map(item =>
      limit(() =>
        refreshSource(item.source, signal, {
          version: item.version,
          validators: options.validators,
        })
      )
    )
  );
  return commitFetchResults(results, options.validators, signal);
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

type EndpointDecision =
  | { status: 'started'; promise: Promise<SourceFetchResult> }
  | { status: 'skipped' };

// Starts endpoint fetches from the stored gateway lists without writing them, so they can overlap
// catalog and provider-model refreshes. Results are committed only after those refreshes succeed.
function createModelEndpointsSpeculation(signal: AbortSignal, options: SelectionOptions) {
  const states = GATEWAY_MODEL_LISTS.map(() => {
    const limit = pLimit(MODEL_ENDPOINTS_CONCURRENCY_PER_GATEWAY);
    const decisions = new Map<string, EndpointDecision>();
    const schedule = (item: ScheduledSource) => {
      if (decisions.has(item.source.url)) return;
      decisions.set(item.source.url, {
        status: 'started',
        promise: limit(() =>
          refreshSource(item.source, signal, {
            version: item.version,
            validators: options.validators,
          })
        ),
      });
    };
    const consider = async (
      sources: MetadataSource<unknown>[],
      selectionOptions: SelectionOptions & { markCurrent?: boolean }
    ) => {
      const undecided = sources.filter(source => !decisions.has(source.url));
      if (undecided.length === 0) return;
      const scheduled = await selectSourcesToRefresh(undecided, selectionOptions);
      const dueUrls = new Set(scheduled.map(item => item.source.url));
      for (const source of undecided) {
        if (!dueUrls.has(source.url)) decisions.set(source.url, { status: 'skipped' });
      }
      for (const item of scheduled) schedule(item);
    };
    return { decisions, consider };
  });

  const settle = async () => {
    await Promise.allSettled(
      states.flatMap(state =>
        [...state.decisions.values()].flatMap(decision =>
          decision.status === 'started' ? [decision.promise] : []
        )
      )
    );
  };

  const start = async () => {
    try {
      const groups = await readModelEndpointsGroups();
      await settleAll(
        groups.map(async (group, index) => {
          await states[index].consider(group.sources, { ...options, markCurrent: false });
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
        for (const source of group.sources) options.validators.markCurrent(source.url);
        await state.consider(group.sources, options);
        const startedEntries = [...state.decisions.entries()].flatMap(([url, decision]) =>
          decision.status === 'started' ? [[url, decision.promise] as const] : []
        );
        const results = await settleAll(startedEntries.map(([, result]) => result));
        const resultByUrl = new Map(
          startedEntries.map(([url], resultIndex) => [url, results[resultIndex]])
        );
        const currentResults = group.sources.flatMap(source => {
          const decision = state.decisions.get(source.url);
          if (!decision || decision.status === 'skipped') return [];
          const result = resultByUrl.get(source.url);
          return result ? [result] : [];
        });
        const failedUrls = await commitFetchResults(currentResults, options.validators, signal);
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

export async function refreshMetadataCache(options: RefreshOptions = {}) {
  const budget = AbortSignal.timeout(REFRESH_BUDGET_MS);
  const validators = new ValidatorSnapshot();
  await validators.load();
  const selectionOptions: SelectionOptions = {
    skipFresh: options.skipFresh ?? false,
    nowMs: Date.now(),
    validators,
  };
  const sources = catalogSources();
  const modelEndpoints = createModelEndpointsSpeculation(budget, selectionOptions);

  try {
    // Fetch only: scheduling returns while the requests continue during the catalog refresh.
    await modelEndpoints.start();
    const failedUrls = await refreshSources(sources, SOURCE_CONCURRENCY, budget, selectionOptions);

    const providers = (await readStoredMetadata(openRouterProvidersSource, db)) ?? [];
    const providerModelsSources = providers.map(provider =>
      openRouterProviderModelsSource(provider.name)
    );
    failedUrls.push(
      ...(await refreshSources(
        providerModelsSources,
        PROVIDER_MODELS_CONCURRENCY,
        budget,
        selectionOptions
      ))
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

    await validators.persist();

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
