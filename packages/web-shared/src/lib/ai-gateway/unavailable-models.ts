import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { GatewayModelListConfigSchema } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

/** Throws on an invalid stored list, so the cached getter keeps its last valid value. */
export async function readUnavailableModelIds(): Promise<string[]> {
  const [row] = await readDb
    .select({ unavailable_models: ai_gateway_config.unavailable_models })
    .from(ai_gateway_config)
    .where(eq(ai_gateway_config.id, 1))
    .limit(1);
  if (!row?.unavailable_models) return [];
  return GatewayModelListConfigSchema.parse(row.unavailable_models).models;
}

const getConfiguredUnavailableModelIds = createCachedFetch(readUnavailableModelIds, 60_000, [], {
  name: 'unavailableModelIds',
});

// Derive the sets once per cached config array so callers that memoize by
// input identity (the enhanced catalog) see a stable Set until the config
// snapshot itself refreshes.
const configuredSets = new WeakMap<readonly string[], ReadonlySet<string>>();
const unavailableSets = new WeakMap<readonly string[], ReadonlySet<string>>();

type ModelIdParts = {
  base: string;
  variants: string[];
};

type UnavailableModelEntry = {
  blocksBare: boolean;
  requiredVariants: string[][];
};

type UnavailableModelMatcher = ReadonlyMap<string, UnavailableModelEntry>;

const unavailableModelMatchers = new WeakMap<ReadonlySet<string>, UnavailableModelMatcher>();

// OpenRouter appends colon-delimited variants after the model slug. Colons
// before the final slash belong to the namespace (for example
// `synthetic/hf:vendor/model`) and are not variant separators.
function parseModelIdParts(modelId: string): ModelIdParts {
  const normalized = modelId.trim().toLowerCase();
  const colonIndex = normalized.indexOf(':', normalized.lastIndexOf('/') + 1);
  if (colonIndex === -1) return { base: normalized, variants: [] };
  return {
    base: normalized.slice(0, colonIndex).trim(),
    variants: normalized
      .slice(colonIndex + 1)
      .split(':')
      .map(variant => variant.trim())
      .filter(variant => variant.length > 0),
  };
}

function getUnavailableModelMatcher(modelIds: ReadonlySet<string>): UnavailableModelMatcher {
  const cached = unavailableModelMatchers.get(modelIds);
  if (cached) return cached;

  const matcher = new Map<string, UnavailableModelEntry>();
  for (const unavailableModelId of modelIds) {
    const { base, variants } = parseModelIdParts(unavailableModelId);
    const entry = matcher.get(base) ?? { blocksBare: false, requiredVariants: [] };
    if (variants.length === 0) {
      entry.blocksBare = true;
    } else {
      entry.requiredVariants.push(variants);
    }
    matcher.set(base, entry);
  }
  unavailableModelMatchers.set(modelIds, matcher);
  return matcher;
}

function isModelInUnavailableSet(modelIds: ReadonlySet<string>, modelId: string): boolean {
  const { base, variants } = parseModelIdParts(modelId);
  const entry = getUnavailableModelMatcher(modelIds).get(base);
  if (!entry) return false;
  if (entry.blocksBare) return true;
  if (variants.length === 0) return false;
  return entry.requiredVariants.some(required =>
    required.every(variant => variants.includes(variant))
  );
}

export async function getConfiguredUnavailableModelIdSet(): Promise<ReadonlySet<string>> {
  const configured = await getConfiguredUnavailableModelIds();
  let set = configuredSets.get(configured);
  if (!set) {
    set = new Set(configured);
    configuredSets.set(configured, set);
  }
  return set;
}

export async function isConfiguredUnavailableModel(modelId: string): Promise<boolean> {
  return isModelInUnavailableSet(await getConfiguredUnavailableModelIdSet(), modelId);
}

export async function getUnavailableModelIds(): Promise<ReadonlySet<string>> {
  const configured = await getConfiguredUnavailableModelIds();
  let set = unavailableSets.get(configured);
  if (!set) {
    set = new Set([AUTO_SMALL_TARGET_MODELS.free, ...configured]);
    unavailableSets.set(configured, set);
  }
  return set;
}

export async function isUnavailableModel(modelId: string): Promise<boolean> {
  return isModelInUnavailableSet(await getUnavailableModelIds(), modelId);
}

// Only free-model families gate free endpoints; non-free unavailable models
// (e.g. region-restricted) must not suppress a family's free endpoints.
export function familyHasUnavailableFreeModel(
  unavailableModelIds: ReadonlySet<string>,
  modelId: string
): boolean {
  const family = normalizeModelId(modelId);
  return [...unavailableModelIds].some(
    unavailableModelId =>
      unavailableModelId.endsWith(':free') && normalizeModelId(unavailableModelId) === family
  );
}
