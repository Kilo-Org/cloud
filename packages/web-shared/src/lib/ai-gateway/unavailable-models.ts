import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { GatewayModelListConfigSchema } from '@kilocode/db/schema-types';
import { eq } from 'drizzle-orm';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  isModelInUnavailableSet,
  parseUnavailableModelIdParts,
} from '@kilocode/worker-utils/unavailable-model-id';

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

// A family's free endpoint is gated when the unavailable matcher blocks that
// family's `:free` variant, whether from a bare or free-specific entry.
export function familyHasUnavailableFreeModel(
  unavailableModelIds: ReadonlySet<string>,
  modelId: string
): boolean {
  const { base } = parseUnavailableModelIdParts(modelId);
  return isModelInUnavailableSet(unavailableModelIds, `${base}:free`);
}
