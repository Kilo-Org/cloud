import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
  isLocalFakeTranscriptionModel,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { findCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isZeroEndpointPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/**
 * Whether Kilo charges nothing for the model. The judgement reads the model id, one process-wide
 * input, `isLocalFakeLlmEnabled()` (the local fake LLM's enablement), so the same id can answer
 * differently when local-fake mode is toggled, and finally the cached OpenRouter model metadata: a
 * model whose every endpoint is priced at zero is free. Custom LLMs follow the same rule; the admin
 * router rejects pricing on a custom LLM whose id matches it.
 */
export async function isFreeModel(model: string): Promise<boolean> {
  return (
    ((isLocalFakeDeterministicModel(model) || isLocalFakeTranscriptionModel(model)) &&
      isLocalFakeLlmEnabled()) ||
    model === KILO_AUTO_FREE_MODEL.id ||
    model === 'openrouter/free' ||
    model.endsWith(':free') ||
    model.endsWith('-free') ||
    model.startsWith('stealth/') ||
    (await isZeroPricedInModelMetadata(model))
  );
}

async function isZeroPricedInModelMetadata(model: string): Promise<boolean> {
  const endpoints = (await getOpenRouterModelsMetadataFromDatabase())[model]?.endpoints;
  return (
    endpoints !== undefined &&
    endpoints.length > 0 &&
    endpoints.every(endpoint => isZeroEndpointPricing(endpoint.pricing))
  );
}

/**
 * Free models are assumed to train on prompts, and so are custom LLMs unless
 * their definition sets `may_train_on_prompts: false`.
 */
export async function hasBestEffortGuessDataCollectionRequirement(model: string): Promise<boolean> {
  const customLlm = await findCustomLlm(model);
  if (customLlm) return customLlm.definition.may_train_on_prompts !== false;
  return await isFreeModel(model);
}

/**
 * Whether the provider privacy preferences rule the model out. `data_collection: 'deny'` rules out
 * models that may train on prompts. `zdr` also rules out every custom LLM, since Kilo does not
 * vouch for zero data retention on an upstream it calls directly.
 */
export async function isDeniedByProviderPrivacy(
  model: string,
  privacy: Pick<OpenRouterProviderConfig, 'data_collection' | 'zdr'> | undefined
): Promise<boolean> {
  if (privacy?.zdr === true) {
    return (
      (await findCustomLlm(model)) !== null ||
      (await hasBestEffortGuessDataCollectionRequirement(model))
    );
  }
  if (privacy?.data_collection === 'deny') {
    return await hasBestEffortGuessDataCollectionRequirement(model);
  }
  return false;
}
