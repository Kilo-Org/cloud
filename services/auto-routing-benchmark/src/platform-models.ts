import {
  ALIAS_MODEL_PREFIX,
  BenchmarkCatalogVariantsSchema,
  getBenchmarkEffortVariants,
  resolveConcreteCatalogModel,
  type BenchmarkConfig,
  type CandidatePricing,
} from '@kilocode/auto-routing-contracts';
import {
  OpenRouterCatalogOpenCodeSchema,
  OpenRouterCatalogPricingSchema,
  OpenRouterClientCatalogModelSchema,
} from '@kilocode/app-shared/model-variants';
import * as z from 'zod';
import { exactPairKey } from './db';
import type { ProfileFailure } from './profile-failure';
import type { RunModelEntry } from './run';
import { currentTraceContext, withTraceRequestInit } from './trace';

const CatalogTokenPriceSchema = z
  .union([z.string().trim().min(1), z.number()])
  .transform(value => Number(value))
  .pipe(z.number().nonnegative())
  .nullable()
  .catch(null);

const BenchmarkCatalogOpenCodeSchema = OpenRouterCatalogOpenCodeSchema.extend({
  variants: BenchmarkCatalogVariantsSchema.optional(),
  // The OpenRouter-shaped variants the pinned v1 CLI resolves, as the Gateway serves them.
  reasoning_options: z.array(z.unknown()).nullable().catch(null).optional(),
  // The CLI's prompt and SDK choices for this model (see probe/family.ts).
  prompt: z.string().nullish(),
  ai_sdk_provider: z.string().nullable().catch(null).optional(),
});

const BenchmarkCatalogPricingSchema = OpenRouterCatalogPricingSchema.pick({
  prompt: true,
  completion: true,
  input_cache_read: true,
})
  .extend({
    prompt: CatalogTokenPriceSchema.optional(),
    completion: CatalogTokenPriceSchema.optional(),
    input_cache_read: CatalogTokenPriceSchema.optional(),
  })
  .nullable()
  .catch(null)
  .optional();

const BenchmarkCatalogArchitectureSchema = z
  .object({
    input_modalities: z.array(z.string()).optional(),
    output_modalities: z.array(z.string()).optional(),
  })
  .optional()
  .catch(undefined);

export const BenchmarkModelCatalogSchema = z.object({
  data: z.array(
    OpenRouterClientCatalogModelSchema.pick({
      id: true,
      alias_target: true,
      supported_parameters: true,
    }).extend({
      id: z.string().trim().min(1),
      architecture: BenchmarkCatalogArchitectureSchema,
      description: z.string().optional(),
      context_length: z.number().nullable().catch(null).optional(),
      max_completion_tokens: z.number().nullable().catch(null).optional(),
      top_provider: z
        .object({ max_completion_tokens: z.number().nullable().catch(null).optional() })
        .nullable()
        .catch(null)
        .optional(),
      opencode: BenchmarkCatalogOpenCodeSchema.optional(),
      pricing: BenchmarkCatalogPricingSchema,
    })
  ),
});

export type CatalogModel = z.infer<typeof BenchmarkModelCatalogSchema>['data'][number];

export type CatalogCapabilityModel = {
  supported_parameters?: readonly string[];
  architecture?: { output_modalities?: readonly string[] } | null;
};

export function catalogModelSupportsTools(model: CatalogCapabilityModel): boolean {
  return model.supported_parameters?.includes('tools') ?? true;
}

export function catalogModelSupportsTextOutput(model: CatalogCapabilityModel): boolean {
  return model.architecture?.output_modalities?.includes('text') ?? true;
}

export function catalogModelIsBenchmarkEligible(model: CatalogCapabilityModel): boolean {
  return catalogModelSupportsTools(model) && catalogModelSupportsTextOutput(model);
}

/**
 * The CLI's output cap and completion fallback, mirrored from the kilo CLI:
 * `OUTPUT_TOKEN_MAX` in `packages/opencode/src/provider/transform.ts` and the
 * `maxOutputTokens` fallback in `packages/kilo-gateway/src/api/models.ts`.
 */
const CLI_OUTPUT_TOKEN_MAX = 32_000;

/**
 * Input tokens every benchmark request needs: the CLI harness prompt (system prompt
 * and tool definitions, about 16.6k tokens) plus a short case.
 */
export const MIN_BENCHMARK_INPUT_TOKENS = 20_000;

export const CATALOG_PAIR_UNAVAILABLE_REASON =
  'Model or variant is unavailable in the executable benchmark catalog.';
export const CATALOG_CONTEXT_TOO_SMALL_REASON = `Model context window leaves fewer than ${MIN_BENCHMARK_INPUT_TOKENS} input tokens after the CLI completion reservation.`;
export const CATALOG_NO_TOOL_SUPPORT_REASON =
  'Model does not support tool calls, which the benchmark CLI requires.';
export const CATALOG_NO_TEXT_OUTPUT_REASON =
  'Model does not support text output, which the benchmark CLI requires.';

/**
 * Input room after the completion budget the CLI reserves on every request, derived
 * the way the CLI derives it from the gateway catalog. Null when the window is unknown.
 */
export function catalogModelInputRoom(model: CatalogModel): number | null {
  if (model.context_length == null) return null;
  const output =
    model.top_provider?.max_completion_tokens ||
    model.max_completion_tokens ||
    Math.ceil(model.context_length * 0.2);
  return model.context_length - Math.min(output, CLI_OUTPUT_TOKEN_MAX);
}

export function catalogSupportsBenchmarkPair(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>,
  pair: { model: string; variant: string | null }
): boolean {
  const index = catalogIndexFor(catalog);
  const model = index.modelsById.get(pair.model);
  if (!model || model.id.startsWith(ALIAS_MODEL_PREFIX)) return false;
  if (!catalogModelIsBenchmarkEligible(model)) return false;
  return variantMatchesModel(index, model, pair.variant);
}

/**
 * Why the drain cannot benchmark this exact pair, or null when it can. Registration
 * admits a pair whose window is too small, so its profile fails here with that reason.
 */
export function benchmarkPairUnavailability(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>,
  pair: { model: string; variant: string | null }
): ProfileFailure | null {
  const index = catalogIndexFor(catalog);
  const model = index.modelsById.get(pair.model);
  if (!model || model.id.startsWith(ALIAS_MODEL_PREFIX)) {
    return { failureClass: 'catalog_absent', reason: CATALOG_PAIR_UNAVAILABLE_REASON };
  }
  if (!catalogModelSupportsTools(model)) {
    return { failureClass: 'catalog_absent', reason: CATALOG_NO_TOOL_SUPPORT_REASON };
  }
  if (!catalogModelSupportsTextOutput(model)) {
    return { failureClass: 'catalog_absent', reason: CATALOG_NO_TEXT_OUTPUT_REASON };
  }
  if (!catalogModelIsBenchmarkEligible(model) || !variantMatchesModel(index, model, pair.variant)) {
    const requested = (pair.variant ?? 'default').slice(0, 60);
    return {
      failureClass: 'catalog_absent',
      reason: `Variant ${requested} is not offered for this model in the executable benchmark catalog.`,
    };
  }
  const room = catalogModelInputRoom(model);
  return room !== null && room < MIN_BENCHMARK_INPUT_TOKENS
    ? { failureClass: 'context_too_small', reason: CATALOG_CONTEXT_TOO_SMALL_REASON }
    : null;
}

/** Expand only current catalog-supported reasoning controls, never saved effort aliases. */
export function platformRegistryEntries(
  config: Pick<BenchmarkConfig, 'deciderModels'>,
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>
): RunModelEntry[] {
  const index = catalogIndexFor(catalog);
  const entries: RunModelEntry[] = [];
  const seen = new Set<string>();
  for (const selected of config.deciderModels) {
    const model = resolveConcreteCatalogModel(selected.id, index.modelsById);
    if (!model || !catalogModelIsBenchmarkEligible(model)) continue;
    for (const variant of index.variantsById.get(model.id) ?? [null]) {
      const key = exactPairKey(model.id, variant);
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({ model: model.id, variant });
    }
  }
  return entries;
}

type CatalogLookupIndex = {
  modelsById: Map<string, CatalogModel>;
  variantsById: Map<string, (string | null)[]>;
  prices: Map<string, CandidatePricing | null>;
  allPrices: Map<string, CandidatePricing | null>;
};

let catalogIndices = new WeakMap<object, CatalogLookupIndex>();

function buildCatalogLookupIndex(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>
): CatalogLookupIndex {
  const modelsById = new Map<string, CatalogModel>();
  const variantsById = new Map<string, (string | null)[]>();
  const prices = new Map<string, CandidatePricing | null>();
  const allPrices = new Map<string, CandidatePricing | null>();
  for (const model of catalog.data) {
    modelsById.set(model.id, model);
    variantsById.set(model.id, getBenchmarkEffortVariants(model));
    const price = catalogModelCandidatePricing(model);
    allPrices.set(model.id, price);
    if (!model.id.startsWith(ALIAS_MODEL_PREFIX)) {
      prices.set(model.id, price);
    }
  }
  return { modelsById, variantsById, prices, allPrices };
}

function catalogIndexFor(catalog: z.infer<typeof BenchmarkModelCatalogSchema>): CatalogLookupIndex {
  let index = catalogIndices.get(catalog);
  if (!index) {
    index = buildCatalogLookupIndex(catalog);
    catalogIndices.set(catalog, index);
  }
  return index;
}

function variantMatchesModel(
  index: CatalogLookupIndex,
  model: CatalogModel,
  variant: string | null
): boolean {
  const variants = index.variantsById.get(model.id) ?? getBenchmarkEffortVariants(model);
  return variants.length > 0 && variants[0] !== null
    ? variant !== null && variants.includes(variant)
    : variant === null;
}

function modelVariantsFromIndex(
  index: CatalogLookupIndex,
  modelId: string
): { model: string; variants: (string | null)[] } | null {
  const model = resolveConcreteCatalogModel(modelId, index.modelsById);
  if (!model) return null;
  return {
    model: model.id,
    variants: [...(index.variantsById.get(model.id) ?? getBenchmarkEffortVariants(model))],
  };
}

export type BenchmarkModelCatalogIndex = {
  modelVariants(modelId: string): { model: string; variants: (string | null)[] } | null;
  candidatePrices(): ReadonlyMap<string, CandidatePricing | null>;
};

/**
 * Reuse the per-catalog lookup index for a top-level operation. Resolving many entries or
 * scanning many ready rows then reads the same map instead of rebuilding it on every lookup.
 */
export function createBenchmarkModelCatalogIndex(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>
): BenchmarkModelCatalogIndex {
  const index = catalogIndexFor(catalog);
  return {
    modelVariants: modelId => modelVariantsFromIndex(index, modelId),
    candidatePrices: () => index.prices,
  };
}

/** The concrete catalog model behind `modelId` and its reasoning variants, or null when absent. */
export function catalogModelVariants(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>,
  modelId: string
): { model: string; variants: (string | null)[] } | null {
  return modelVariantsFromIndex(catalogIndexFor(catalog), modelId);
}

/** Convert a catalog model's pricing into the candidate pricing contract, or null when unpriced. */
export function catalogModelCandidatePricing(
  model: Pick<CatalogModel, 'pricing'>
): CandidatePricing | null {
  const pricing = model.pricing;
  if (pricing?.prompt == null || pricing.completion == null) return null;
  return {
    promptUsdPerToken: pricing.prompt,
    completionUsdPerToken: pricing.completion,
    cacheReadUsdPerToken: pricing.input_cache_read ?? null,
  };
}

export function catalogCandidatePrices(
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>
): ReadonlyMap<string, CandidatePricing | null> {
  return catalogIndexFor(catalog).allPrices;
}

/**
 * What a reply's tokens cost at the catalog's prices, for a reply that arrives without the
 * gateway's billed cost. Cached input is a subset of the reported input; usage the catalog
 * cannot price, and counts no reply can have, return null instead of a made-up cost.
 */
export function catalogUsageCostUsd(
  model: CatalogModel,
  usage: {
    inputTokens: number | null;
    cachedInputTokens: number | null;
    outputTokens: number | null;
  }
): number | null {
  const pricing = catalogModelCandidatePricing(model);
  if (!pricing) return null;
  if (usage.inputTokens == null && usage.outputTokens == null) return null;
  const input = usage.inputTokens ?? 0;
  const cachedInput = usage.cachedInputTokens ?? 0;
  const output = usage.outputTokens ?? 0;
  if ([input, cachedInput, output].some(count => !Number.isSafeInteger(count) || count < 0)) {
    return null;
  }
  const cached = Math.min(cachedInput, input);
  const costUsd =
    (input - cached) * pricing.promptUsdPerToken +
    cached * (pricing.cacheReadUsdPerToken ?? pricing.promptUsdPerToken) +
    output * pricing.completionUsdPerToken;
  return Number.isFinite(costUsd) && costUsd >= 0 ? costUsd : null;
}

type CatalogCacheEntry = {
  catalog: z.infer<typeof BenchmarkModelCatalogSchema>;
  expiresAt: number;
};

const CATALOG_CACHE_TTL_MS = 30_000;
const CATALOG_CACHE_MAX_ENTRIES = 32;

let catalogCacheGeneration = 0;
let catalogCaches = new WeakMap<typeof fetch, Map<string, CatalogCacheEntry>>();

/**
 * Drop every cached remote catalog, including preventing in-flight lookups from repopulating.
 * Resolved plain-data catalogs only are cached; in-flight promises are never shared across calls
 * because Worker isolates forbid reusing another request's fetch-backed promise.
 */
export function invalidateBenchmarkModelCatalogCache(): void {
  catalogCacheGeneration += 1;
  catalogCaches = new WeakMap();
  catalogIndices = new WeakMap();
}

function catalogCacheBucket(fetchImpl: typeof fetch): Map<string, CatalogCacheEntry> {
  let bucket = catalogCaches.get(fetchImpl);
  if (!bucket) {
    bucket = new Map();
    catalogCaches.set(fetchImpl, bucket);
  }
  return bucket;
}

function touchCatalogCacheEntry(
  bucket: Map<string, CatalogCacheEntry>,
  key: string,
  entry: CatalogCacheEntry
): void {
  bucket.delete(key);
  bucket.set(key, entry);
}

function evictCatalogCacheEntries(bucket: Map<string, CatalogCacheEntry>): void {
  while (bucket.size > CATALOG_CACHE_MAX_ENTRIES) {
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) return;
    bucket.delete(oldest);
  }
}

/** Upper bound on the catalog response fetch and body read. */
export const BENCHMARK_CATALOG_BODY_TIMEOUT_MS = 10_000;

export async function fetchBenchmarkModelCatalog(
  env: { KILO_WEB_API_BASE_URL: string },
  fetchImpl: typeof fetch = fetch,
  options: { bypassCache?: boolean; bodyTimeoutMs?: number } = {}
): Promise<z.infer<typeof BenchmarkModelCatalogSchema>> {
  const bucket = catalogCacheBucket(fetchImpl);
  const url = new URL('/api/openrouter/models', env.KILO_WEB_API_BASE_URL);
  const key = url.href;
  if (!options.bypassCache) {
    const existing = bucket.get(key);
    if (existing) {
      if (existing.expiresAt > Date.now()) {
        touchCatalogCacheEntry(bucket, key, existing);
        return existing.catalog;
      }
      bucket.delete(key);
    }
  }
  const generation = catalogCacheGeneration;
  const response = await fetchImpl(
    url,
    withTraceRequestInit(
      { signal: AbortSignal.timeout(options.bodyTimeoutMs ?? BENCHMARK_CATALOG_BODY_TIMEOUT_MS) },
      currentTraceContext()
    )
  );
  if (!response.ok) throw new Error(`benchmark model catalog failed: HTTP ${response.status}`);
  const catalog = BenchmarkModelCatalogSchema.parse(await response.json());
  if (generation === catalogCacheGeneration && catalogCaches.get(fetchImpl) === bucket) {
    bucket.delete(key);
    bucket.set(key, { catalog, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS });
    evictCatalogCacheEntries(bucket);
  }
  return catalog;
}
