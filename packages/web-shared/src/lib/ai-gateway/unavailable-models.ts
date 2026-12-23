import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { GatewayModelListConfigSchema } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

// Entries deliberately match exact IDs: a bare ID does not block variants such as `:free` or
// `:online`. To block every variant, list each one.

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
  return (await getConfiguredUnavailableModelIdSet()).has(modelId);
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
  return (await getUnavailableModelIds()).has(modelId);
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
