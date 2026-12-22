import { familyHasUnavailableFreeModel } from '@kilocode/web-shared/lib/ai-gateway/unavailable-models';
import { isModelInUnavailableSet } from '@kilocode/worker-utils/unavailable-model-id';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import {
  getOpenRouterAliasTarget,
  type GatewayModelMap,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';

type ProviderModels = Array<{
  provider: { slug: string };
  models: OpenRouterModel[];
}>;

export type OpenRouterFreeEndpoint = {
  modelId: string;
  providerId: string;
};

export function getOpenRouterFreeEndpoints(
  providerModelData: ProviderModels,
  unavailableModelIds: ReadonlySet<string>
): OpenRouterFreeEndpoint[] {
  const endpoints: OpenRouterFreeEndpoint[] = [];
  for (const { provider, models } of providerModelData) {
    const providerId = normalizeInferenceProviderId(provider.slug);
    for (const model of models) {
      if (
        model.endpoint?.is_free &&
        !familyHasUnavailableFreeModel(unavailableModelIds, model.slug)
      ) {
        endpoints.push({ modelId: normalizeModelId(model.slug), providerId });
      }
    }
  }
  return endpoints;
}

export async function applyFreeEndpointDataPolicy({
  providerModelData,
  openRouterFreeEndpoints,
  storedModels,
  unavailableModelIds,
}: {
  providerModelData: ProviderModels;
  openRouterFreeEndpoints: ReadonlyArray<OpenRouterFreeEndpoint>;
  storedModels: GatewayModelMap;
  unavailableModelIds: ReadonlySet<string>;
}): Promise<void> {
  const kiloFree = new Map<string, boolean>();
  for (const { provider, models } of providerModelData) {
    const providerId = normalizeInferenceProviderId(provider.slug);
    for (const model of models) {
      if (!model.endpoint) continue;

      const variantId = getSnapshotModelVariantId(model);
      const servedId = getOpenRouterAliasTarget(storedModels, variantId) ?? variantId;
      const modelId = normalizeModelId(servedId);
      const hasFreeOpenRouterEndpoint = openRouterFreeEndpoints.some(
        endpoint => endpoint.modelId === modelId && endpoint.providerId === providerId
      );
      if (!hasFreeOpenRouterEndpoint) {
        if (isModelInUnavailableSet(unavailableModelIds, servedId)) continue;
        if (!kiloFree.has(servedId)) kiloFree.set(servedId, await isFreeModel(servedId));
        if (!kiloFree.get(servedId)) continue;
      }

      model.endpoint.data_policy = {
        training: true,
        retainsPrompts: true,
      };
    }
  }
}
