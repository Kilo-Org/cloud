import { VercelModelIdOverridesConfigSchema } from '@kilocode/db/schema-types';
import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { readVercelModelIdOverridesConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row';
import {
  AUTO_SMALL_FREE_MODEL_UPSTREAM_ID,
  isAutoSmallFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { resolveOpenRouterModelAlias } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

export type VercelModelIdOverrides = ReadonlyMap<string, string>;

const vercelModelPrefixMapping: Record<string, string | undefined> = {
  'bytedance-seed': 'bytedance',
  mistralai: 'mistral',
  mongodb: 'voyage',
  qwen: 'alibaba',
  typesafe: 'typesafe-ai',
  'x-ai': 'spacexai',
  'z-ai': 'zai',
};

const openRouterModelPrefixMapping: Record<string, string | undefined> = Object.fromEntries(
  Object.entries(vercelModelPrefixMapping)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([openRouterPrefix, vercelPrefix]): [string, string] => [vercelPrefix, openRouterPrefix])
);

type VersionTemplate = `${string}{version}${string}`;

function versionedMapping(openRouter: VersionTemplate, vercel: VersionTemplate, version: RegExp) {
  function mapper(from: VersionTemplate, to: VersionTemplate) {
    const [prefix, suffix] = from.split('{version}');
    return (id: string) => {
      if (!id.startsWith(prefix) || !id.endsWith(suffix)) return undefined;
      const value = id.slice(prefix.length, id.length - suffix.length);
      return version.test(value) ? to.replace('{version}', value) : undefined;
    };
  }
  return { toVercel: mapper(openRouter, vercel), toOpenRouter: mapper(vercel, openRouter) };
}

// Match the entire version so variants and nonzero patch releases stay distinct.
const versionedModelMappings = [
  versionedMapping('typesafe/jev-{version}', 'typesafe-ai/jev-{version}.0', /^\d+\.\d+$/),
  versionedMapping('cohere/embed-v{version}', 'cohere/embed-v{version}.0', /^\d+$/),
  versionedMapping('cohere/embed-{version}-fast', 'cohere/embed-v{version}.0-fast', /^\d+$/),
  versionedMapping('cohere/embed-{version}-pro', 'cohere/embed-v{version}.0-pro', /^\d+$/),
];

// Embedding and System One models that the gateways name differently. The generated overrides miss
// them because models.dev does not list these OpenRouter models.
const exactModelMappings: readonly (readonly [openRouter: string, vercel: string])[] = [
  ['microsoft/microsoft-decision-1.1', 'microsoft/decision-1.1'],
  ['mistralai/codestral-embed-2505', 'mistral/codestral-embed'],
  ['mistralai/mistral-embed-2312', 'mistral/mistral-embed'],
  ['parallel/decisions-fast', 'parallel/parallel-decisions-fast'],
  ['scaledown/classify-1', 'scaledown/scaledown-classify-1'],
];

const exactMappings = {
  toVercel: new Map(exactModelMappings),
  toOpenRouter: new Map(exactModelMappings.map(([openRouter, vercel]) => [vercel, openRouter])),
};

/** Throws on an invalid stored config, so the cached getter keeps its last valid value. */
export async function readVercelModelIdOverrides(): Promise<VercelModelIdOverrides> {
  const stored = await readVercelModelIdOverridesConfig();
  if (!stored) return new Map();
  const { overrides } = VercelModelIdOverridesConfigSchema.parse(stored);
  return new Map(overrides.map(o => [o.openrouter_model_id, o.vercel_model_id]));
}

export const getVercelModelIdOverrides = createCachedFetch<VercelModelIdOverrides>(
  readVercelModelIdOverrides,
  60_000,
  new Map(),
  { name: 'vercelModelIdOverrides' }
);

function mapBuiltInModelId(modelId: string, direction: 'toVercel' | 'toOpenRouter'): string {
  const exact = exactMappings[direction].get(modelId);
  if (exact) return exact;
  for (const mapping of versionedModelMappings) {
    const mapped = mapping[direction](modelId);
    if (mapped) return mapped;
  }
  const prefixMapping =
    direction === 'toVercel' ? vercelModelPrefixMapping : openRouterModelPrefixMapping;
  const slashIndex = modelId.indexOf('/');
  if (slashIndex < 0) {
    return modelId;
  }
  const prefix = prefixMapping[modelId.slice(0, slashIndex)];
  return prefix ? prefix + modelId.slice(slashIndex) : modelId;
}

/** The Vercel model ID derived from the built-in rules, ignoring admin overrides. */
export function mapResolvedModelIdToVercelWithoutOverrides(modelId: string): string {
  const internalId = isAutoSmallFreeModel(modelId) ? AUTO_SMALL_FREE_MODEL_UPSTREAM_ID : modelId;
  return mapBuiltInModelId(internalId, 'toVercel');
}

export function mapResolvedModelIdToVercel(
  modelId: string,
  overrides: VercelModelIdOverrides
): string {
  return overrides.get(modelId) ?? mapResolvedModelIdToVercelWithoutOverrides(modelId);
}

/**
 * The OpenRouter-style ID that `mapResolvedModelIdToVercel` maps to `vercelModelId`, so a model
 * listed under it routes back to that Vercel model. Undefined when no candidate maps back.
 */
export function mapVercelModelIdToOpenRouter(
  vercelModelId: string,
  overrides: VercelModelIdOverrides
): string | undefined {
  const overriddenIds = [...overrides]
    .filter(([, overrideVercelModelId]) => overrideVercelModelId === vercelModelId)
    .map(([openRouterModelId]) => openRouterModelId);
  const builtInId = mapBuiltInModelId(vercelModelId, 'toOpenRouter');
  return [...overriddenIds, builtInId].find(
    openRouterModelId => mapResolvedModelIdToVercel(openRouterModelId, overrides) === vercelModelId
  );
}

/** Include every configured alias and each built-in ID that still routes to its target. */
export function getVercelModelIdsWithAliases(
  vercelIds: ReadonlySet<string>,
  overrides: VercelModelIdOverrides
): ReadonlySet<string> {
  const ids = new Set<string>();
  const noOverrides = new Map<string, string>();
  for (const id of vercelIds) {
    ids.add(id);
    const builtIn = mapVercelModelIdToOpenRouter(id, noOverrides);
    if (builtIn && mapResolvedModelIdToVercel(builtIn, overrides) === id) ids.add(builtIn);
  }
  for (const [alias, target] of overrides) {
    if (vercelIds.has(target)) ids.add(alias);
  }
  return ids;
}

export async function mapModelIdToVercel(modelId: string): Promise<string> {
  return (await resolveVercelModelId(modelId)).vercelModelId;
}

/**
 * The Vercel model ID for a Kilo model ID, along with the admin overrides that produced it.
 * Routing callers need both: the ID to name the model and the overrides to reverse it.
 * Catalog passes may pass overrides they already loaded so every model in the pass uses one
 * snapshot instead of reading the cached overrides per model.
 */
export async function resolveVercelModelId(
  modelId: string,
  overrides?: VercelModelIdOverrides | Promise<VercelModelIdOverrides>
): Promise<{ vercelModelId: string; overrides: VercelModelIdOverrides }> {
  const [resolvedModelId, resolvedOverrides] = await Promise.all([
    modelId.startsWith('~') ? resolveOpenRouterModelAlias(modelId) : modelId,
    overrides ?? getVercelModelIdOverrides(),
  ]);
  return {
    vercelModelId: mapResolvedModelIdToVercel(resolvedModelId, resolvedOverrides),
    overrides: resolvedOverrides,
  };
}
