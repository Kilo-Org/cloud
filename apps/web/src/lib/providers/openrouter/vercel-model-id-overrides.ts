import {
  VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT,
  type VercelModelIdOverride,
} from '@kilocode/db/schema-types';
import { mapResolvedModelIdToVercelWithoutOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  ModelsDevProviderSchema,
  type ModelsDevCatalog,
} from '@/lib/providers/direct-byok/models-dev';

const MODELS_DEV_OPENROUTER_PROVIDER = 'openrouter';
const MODELS_DEV_VERCEL_PROVIDER = 'vercel';

/** Vendors that OpenRouter splits over several prefixes, by the Vercel prefix that covers them. */
const vercelPrefixByOpenRouterPrefix: ReadonlyMap<string, string> = new Map([
  ['meta-llama', 'meta'],
]);

function preferredModelId(current: string | undefined, candidate: string): string {
  if (!current) return candidate;
  if (candidate.length !== current.length) {
    return candidate.length < current.length ? candidate : current;
  }
  return candidate < current ? candidate : current;
}

function vendorPrefix(modelId: string): string | undefined {
  const slashIndex = modelId.indexOf('/');
  if (slashIndex <= 0) return undefined;
  return modelId.slice(0, slashIndex);
}

function compareByOpenRouterModelId(a: VercelModelIdOverride, b: VercelModelIdOverride): number {
  return a.openrouter_model_id < b.openrouter_model_id
    ? -1
    : a.openrouter_model_id > b.openrouter_model_id
      ? 1
      : 0;
}

/** Free and paid models share a canonical ID, so they are indexed apart and never paired. */
async function canonicalIndexKey(canonicalId: string, modelId: string) {
  return `${(await isFreeModel(modelId)) ? 'free' : 'paid'}:${canonicalId}`;
}

async function indexIdsByCanonicalId(
  entry: unknown,
  providerId: string,
  availableModelIds: ReadonlySet<string>
): Promise<ReadonlyMap<string, string>> {
  const index = new Map<string, string>();
  const provider = ModelsDevProviderSchema.safeParse(entry);
  if (!provider.success) {
    throw new Error(`models.dev catalog is missing a valid ${providerId} provider entry`);
  }

  const keyedIds = await Promise.all(
    Object.values(provider.data.models).flatMap(model =>
      model.canonical_model_id && availableModelIds.has(model.id)
        ? [
            canonicalIndexKey(model.canonical_model_id, model.id).then(key => ({
              key,
              id: model.id,
            })),
          ]
        : []
    )
  );
  for (const { key, id } of keyedIds) {
    index.set(key, preferredModelId(index.get(key), id));
  }
  return index;
}

export async function buildVercelModelIdOverrides(params: {
  modelsDevCatalog: ModelsDevCatalog;
  openrouterModelIds: ReadonlySet<string>;
  vercelModelIds: ReadonlySet<string>;
}): Promise<VercelModelIdOverride[]> {
  const { modelsDevCatalog, openrouterModelIds, vercelModelIds } = params;
  const openrouterByCanonicalId = await indexIdsByCanonicalId(
    modelsDevCatalog[MODELS_DEV_OPENROUTER_PROVIDER],
    MODELS_DEV_OPENROUTER_PROVIDER,
    openrouterModelIds
  );
  const vercelByCanonicalId = await indexIdsByCanonicalId(
    modelsDevCatalog[MODELS_DEV_VERCEL_PROVIDER],
    MODELS_DEV_VERCEL_PROVIDER,
    vercelModelIds
  );

  const generatedOverrides: VercelModelIdOverride[] = [];
  for (const [indexKey, openrouterModelId] of openrouterByCanonicalId) {
    const vercelModelId = vercelByCanonicalId.get(indexKey);
    if (!vercelModelId) continue;
    if (openrouterModelId === vercelModelId) continue;
    const builtinVercelModelId = mapResolvedModelIdToVercelWithoutOverrides(openrouterModelId);
    if (builtinVercelModelId === vercelModelId) continue;
    if (vercelModelIds.has(builtinVercelModelId)) continue;
    const builtinPrefix = vendorPrefix(builtinVercelModelId);
    const vercelPrefix = vendorPrefix(vercelModelId);
    if (!builtinPrefix || !vercelPrefix) continue;
    if ((vercelPrefixByOpenRouterPrefix.get(builtinPrefix) ?? builtinPrefix) !== vercelPrefix) {
      continue;
    }
    generatedOverrides.push({
      openrouter_model_id: openrouterModelId,
      vercel_model_id: vercelModelId,
    });
  }
  generatedOverrides.sort(compareByOpenRouterModelId);

  if (generatedOverrides.length > VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT) {
    console.warn(
      `[vercel-model-id-overrides] dropping ${generatedOverrides.length - VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT} overrides beyond the ${VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT} limit`
    );
    generatedOverrides.length = VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT;
  }

  return generatedOverrides;
}
