import {
  isVercelUserByokProviderAllowedInNormalizedSet,
  openRouterToVercelInferenceProviderId,
  type UserByokProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  VIRTUAL_PROVIDER,
  withoutVirtualProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import {
  canRouteToVercel,
  canRouteVercelModelWithAllowedProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';
import {
  extractVercelInferenceProviderIdsFromModel,
  getVercelLanguageModelIds,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getVercelModelIdOverrides,
  resolveVercelModelId,
  type VercelModelIdOverrides,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

/** The allow-list in Vercel provider ids, without the snapshot-only virtual provider. */
export function normalizeAllowedVercelProviders(
  allowedProviders: ReadonlySet<string>
): ReadonlySet<string> {
  const normalized = new Set<string>();
  for (const provider of allowedProviders) {
    if (provider === VIRTUAL_PROVIDER.slug) continue;
    normalized.add(openRouterToVercelInferenceProviderId(provider));
  }
  return normalized;
}

/**
 * Pass-local state for evaluating Vercel AI Gateway eligibility across a catalog:
 * the routing metadata is preloaded once and per-model resolution and allow-list
 * normalization are memoized for the length of that pass.
 */
export type UserByokAvailabilityContext = {
  getVercelLanguageModelIds(): Promise<ReadonlySet<string>>;
  getVercelModelsMetadata(): Promise<GatewayModelMap>;
  resolveVercelModelId(modelId: string): Promise<string>;
  normalizeAllowedProviders(
    allowedProviders: ReadonlySet<string> | undefined
  ): ReadonlySet<string> | undefined;
};

export async function createUserByokAvailabilityContext({
  preloadVercelLanguageModelIds = false,
  preloadVercelModelIdOverrides = false,
  vercelModelsMetadata = null,
}: {
  preloadVercelLanguageModelIds?: boolean;
  preloadVercelModelIdOverrides?: boolean;
  vercelModelsMetadata?: GatewayModelMap | null;
} = {}): Promise<UserByokAvailabilityContext> {
  // Language model ids and endpoint metadata must come from one snapshot so the two
  // checks cannot observe different metadata refreshes.
  const preloadMetadata = preloadVercelLanguageModelIds && !vercelModelsMetadata;
  const [preloadedMetadata, preloadedOverrides] = await Promise.all([
    preloadMetadata ? getVercelModelsMetadataFromDatabase() : null,
    preloadVercelModelIdOverrides ? getVercelModelIdOverrides() : null,
  ]);
  let vercelLanguageModelIds: ReadonlySet<string> | null = null;
  let vercelModelIdOverrides = preloadedOverrides;
  let metadataPromise: Promise<GatewayModelMap> | null = vercelModelsMetadata
    ? Promise.resolve(vercelModelsMetadata)
    : preloadedMetadata
      ? Promise.resolve(preloadedMetadata)
      : null;
  const resolvedModelIds = new Map<string, Promise<string>>();
  const normalizedAllowedProviders = new WeakMap<ReadonlySet<string>, ReadonlySet<string>>();

  const getMetadata = async (): Promise<GatewayModelMap> => {
    if (!metadataPromise) {
      metadataPromise = getVercelModelsMetadataFromDatabase();
    }
    return metadataPromise;
  };
  const getLanguageModelIds = async (): Promise<ReadonlySet<string>> => {
    if (!vercelLanguageModelIds) {
      vercelLanguageModelIds = new Set(getVercelLanguageModelIds(await getMetadata()));
    }
    return vercelLanguageModelIds;
  };
  const getModelIdOverrides = async (): Promise<VercelModelIdOverrides> => {
    if (!vercelModelIdOverrides) {
      vercelModelIdOverrides = await getVercelModelIdOverrides();
    }
    return vercelModelIdOverrides;
  };

  return {
    getVercelLanguageModelIds: getLanguageModelIds,
    getVercelModelsMetadata: getMetadata,
    async resolveVercelModelId(modelId) {
      const cached = resolvedModelIds.get(modelId);
      if (cached) return cached;
      const resolved = (async () => {
        const overrides = await getModelIdOverrides();
        return (await resolveVercelModelId(modelId, overrides)).vercelModelId;
      })();
      resolvedModelIds.set(modelId, resolved);
      return resolved;
    },
    normalizeAllowedProviders(allowedProviders) {
      if (!allowedProviders) return undefined;
      const cached = normalizedAllowedProviders.get(allowedProviders);
      if (cached) return cached;
      const normalized = normalizeAllowedVercelProviders(allowedProviders);
      normalizedAllowedProviders.set(allowedProviders, normalized);
      return normalized;
    },
  };
}

/**
 * Whether Vercel can honor `normalizedAllowedProviders` for `modelId`, using the
 * context's preloaded routing metadata instead of re-reading it per model. Matches
 * `canRouteToVercel(modelId, { only })`: fails open when the model has no endpoint
 * metadata entry, and maps endpoint provider ids to their Vercel routing form.
 */
async function canRoutePreloadedModelToVercel(
  context: UserByokAvailabilityContext,
  modelId: string,
  normalizedAllowedProviders: ReadonlySet<string>
): Promise<boolean> {
  const [vercelLanguageModelIds, vercelModelId] = await Promise.all([
    context.getVercelLanguageModelIds(),
    context.resolveVercelModelId(modelId),
  ]);
  if (!vercelLanguageModelIds.has(vercelModelId)) return false;
  const vercelModelsMetadata: GatewayModelMap = await context.getVercelModelsMetadata();
  const vercelModel = Object.hasOwn(vercelModelsMetadata, vercelModelId)
    ? vercelModelsMetadata[vercelModelId]
    : undefined;
  if (!vercelModel) return true;
  return canRouteVercelModelWithAllowedProviders(
    extractVercelInferenceProviderIdsFromModel(vercelModel),
    normalizedAllowedProviders
  );
}

/**
 * Whether an enabled key among `modelProviders` serves `modelId` with the
 * user's own credentials. As routing requires, a provider key counts only when
 * the organization's allowed providers for the model admit it, and a Vercel AI
 * Gateway key only when Vercel can honor them; otherwise the request falls
 * through to a route Kilo pays for. An explicitly empty normalized allow-list
 * admits no provider, including gateway keys.
 */
export async function hasEnabledUserByokForModel({
  modelId,
  modelProviders,
  enabledProviderIds,
  allowedProviders,
  context,
}: {
  modelId: string;
  modelProviders: readonly UserByokProviderId[];
  enabledProviderIds: ReadonlySet<UserByokProviderId>;
  allowedProviders: ReadonlySet<string> | undefined;
  context?: UserByokAvailabilityContext;
}): Promise<boolean> {
  const normalizedAllowedProviders = context
    ? context.normalizeAllowedProviders(allowedProviders)
    : allowedProviders
      ? normalizeAllowedVercelProviders(allowedProviders)
      : undefined;
  if (normalizedAllowedProviders?.size === 0) return false;
  for (const providerId of modelProviders) {
    if (!enabledProviderIds.has(providerId)) continue;
    if (!isVercelUserByokProviderAllowedInNormalizedSet(providerId, normalizedAllowedProviders)) {
      continue;
    }
    if (providerId !== 'vercel-ai-gateway' || !normalizedAllowedProviders) return true;
    if (context) {
      if (await canRoutePreloadedModelToVercel(context, modelId, normalizedAllowedProviders)) {
        return true;
      }
    } else if (allowedProviders) {
      const only = withoutVirtualProvider([...allowedProviders]);
      if (await canRouteToVercel(modelId, { only })) return true;
    }
  }
  return false;
}
