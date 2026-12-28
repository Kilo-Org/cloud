import type { CustomLlmDefinition } from '@kilocode/db/schema-types';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { isOpenRouterFreeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  isLocalFakeDeterministicModel,
  isLocalFakeLlmEnabled,
  isLocalFakeTranscriptionModel,
} from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { findCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getCustomPricingConfig } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing-config';
import type { OpenRouterProviderConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

function matchesFreeModelIdRules(model: string): boolean {
  return (
    ((isLocalFakeDeterministicModel(model) || isLocalFakeTranscriptionModel(model)) &&
      isLocalFakeLlmEnabled()) ||
    model === KILO_AUTO_FREE_MODEL.id ||
    isOpenRouterFreeModelId(model) ||
    model.endsWith('-free')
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
  if (matchesFreeModelIdRules(model)) return true;
  const { free_models } = await getCustomPricingConfig();
  // Configured ids are lowercase; some callers pass a legacy mixed-case custom LLM id.
  return free_models.includes(model.toLowerCase());
}

/**
 * Whether a custom LLM may train on prompts. Free ids always count as training,
 * even if an unvalidated definition sets `may_train_on_prompts: false`; paid
 * custom LLMs train by default unless the definition opts out.
 */
export function customLlmMayTrainOnPrompts(
  definition: Pick<CustomLlmDefinition, 'may_train_on_prompts'>,
  isFree: boolean
): boolean {
  return isFree || definition.may_train_on_prompts !== false;
}

/**
 * Free models are assumed to train on prompts, and so are custom LLMs according
 * to `customLlmMayTrainOnPrompts`.
 */
export async function hasBestEffortGuessDataCollectionRequirement(model: string): Promise<boolean> {
  const customLlm = await findCustomLlm(model);
  if (customLlm) return customLlmMayTrainOnPrompts(customLlm.definition, await isFreeModel(model));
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
