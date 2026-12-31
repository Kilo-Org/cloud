import {
  AUTO_FREE_FALLBACK_MODEL,
} from '@kilocode/web-shared/lib/ai-gateway/auto-model/auto-free-config.constants';
import {
  AUTO_SMALL_FREE_MODEL_UPSTREAM_ID,
  isAutoSmallFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { compileProviderPreferences } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { withIgnoredProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/apply-provider-specific-logic';
import {
  getOpenRouterChatModelIdsFromDatabase,
  getOpenRouterModelsMetadataFromDatabase,
  resolveOpenRouterModelAlias,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

/**
 * Whether OpenRouter serves `requestedModel` under the effective provider preferences. Uses the
 * effective catalog id for the auto-small free model (upstream id differs from its catalog alias).
 */
export async function openRouterServesAllowedProvider({
  requestedModel,
  getRoutingProviderConfig,
  kiloIgnoredProviders = [],
}: {
  requestedModel: string;
  getRoutingProviderConfig: () => Promise<OpenRouterProviderConfig | undefined>;
  kiloIgnoredProviders?: readonly string[];
}): Promise<boolean> {
  const openRouterModelId = (
    isAutoSmallFreeModel(requestedModel)
      ? AUTO_SMALL_FREE_MODEL_UPSTREAM_ID
      : await resolveOpenRouterModelAlias(requestedModel)
  ).toLowerCase();
  const [openRouterModelIds, openRouterModels, providerConfig] = await Promise.all([
    getOpenRouterChatModelIdsFromDatabase(),
    getOpenRouterModelsMetadataFromDatabase(),
    getRoutingProviderConfig(),
  ]);
  if (!openRouterModelIds.has(openRouterModelId)) return false;
  if (!Object.hasOwn(openRouterModels, openRouterModelId)) return false;
  const model = openRouterModels[openRouterModelId];
  if (!model) return false;
  const preferences = compileProviderPreferences(
    withIgnoredProviders(providerConfig, [...kiloIgnoredProviders])
  );
  // `openrouter/free` is a virtual router model whose OpenRouter catalog entry has no static endpoints.
  if (openRouterModelId === AUTO_FREE_FALLBACK_MODEL.model && model.endpoints.length === 0) {
    return preferences.only === undefined;
  }
  return model.endpoints.some(({ tag }) => !tag || preferences.allows(tag));
}
