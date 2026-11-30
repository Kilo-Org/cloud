import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
  isLocalFakeTranscriptionModel,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import {
  findCustomLlm,
  findPartnerCustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { isZeroEndpointPricing } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/display-pricing';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';

/**
 * Whether the model id alone makes the model free. The judgement reads the id plus one
 * process-wide input, `isLocalFakeLlmEnabled()` (the local fake LLM's enablement), so the same id
 * can answer differently when local-fake mode is toggled. Custom LLMs are judged by this rule
 * only, so gateway metadata never waives their configured price; the admin router rejects pricing
 * on a custom LLM whose id matches it.
 */
export function isFreeModelId(model: string): boolean {
  return (
    ((isLocalFakeDeterministicModel(model) || isLocalFakeTranscriptionModel(model)) &&
      isLocalFakeLlmEnabled()) ||
    model === KILO_AUTO_FREE_MODEL.id ||
    model === 'openrouter/free' ||
    model.endsWith(':free') ||
    model.endsWith('-free') ||
    model.startsWith('stealth/')
  );
}

/**
 * Whether Kilo charges nothing for the model: its id makes it free, or the gateway metadata shows
 * that every route Kilo pays for costs nothing (see `isZeroPricedOnEveryKiloRoute`).
 */
export async function isFreeModel(model: string): Promise<boolean> {
  return isFreeModelId(model) || (await isZeroPricedOnEveryKiloRoute(model));
}

/**
 * Stored endpoint prices cover token, image input, request, web search and reasoning charges, but
 * not per-output charges such as a song or a generated image, so only text-in, text-out models
 * qualify. A Vercel listing, a custom LLM or a partner route under the id would be billed at its
 * own price, so any of them rules the model out.
 */
async function isZeroPricedOnEveryKiloRoute(model: string): Promise<boolean> {
  const openRouterModel = (await getOpenRouterModelsMetadataFromDatabase())[model];
  if (
    !openRouterModel ||
    !hasOnlyTokenPricedModalities(openRouterModel) ||
    openRouterModel.endpoints.length === 0 ||
    !openRouterModel.endpoints.every(endpoint => isZeroEndpointPricing(endpoint.pricing))
  ) {
    return false;
  }
  const [customLlm, partner, vercelModels, vercelModelId] = await Promise.all([
    findCustomLlm(model),
    findPartnerCustomLlm(model),
    getVercelModelsMetadataFromDatabase(),
    mapModelIdToVercel(model),
  ]);
  return !customLlm && !partner && !Object.hasOwn(vercelModels, vercelModelId);
}

const TOKEN_PRICED_INPUT_MODALITIES = new Set(['text', 'image']);

function hasOnlyTokenPricedModalities(model: GatewayModelWithEndpoints): boolean {
  const { input_modalities, output_modalities } = model.architecture ?? {};
  return (
    input_modalities !== undefined &&
    output_modalities !== undefined &&
    input_modalities.every(modality => TOKEN_PRICED_INPUT_MODALITIES.has(modality)) &&
    output_modalities.every(modality => modality === 'text')
  );
}

/**
 * Free models are assumed to train on prompts, and so are custom LLMs unless
 * their definition sets `may_train_on_prompts: false`. This deliberately covers
 * models free by gateway metadata too: subsidised inference often rests on
 * private agreements with the provider that public endpoint data policies do
 * not reflect.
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
