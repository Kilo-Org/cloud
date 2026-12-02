import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
  isLocalFakeTranscriptionModel,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { findCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

/**
 * Whether the model id alone makes the model free, without the configured `free_models`. Use it
 * where the answer must describe the upstream model rather than what Kilo bills, or must not change
 * when an admin edits `free_models`.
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
 * Whether Kilo charges nothing for the model. The judgement reads the model id, the exact ids
 * listed in the custom pricing config's `free_models`, and one process-wide input,
 * `isLocalFakeLlmEnabled()` (the local fake LLM's enablement), so the same id can answer
 * differently when local-fake mode is toggled. Custom LLMs follow the same rule; the admin router
 * rejects pricing on a custom LLM whose id matches it.
 */
export async function isFreeModel(model: string): Promise<boolean> {
  if (isFreeModelId(model)) return true;
  const { free_models } = await getCustomPricingConfig();
  // Configured ids are lowercase; some callers pass a legacy mixed-case custom LLM id.
  return free_models.includes(model.toLowerCase());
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
