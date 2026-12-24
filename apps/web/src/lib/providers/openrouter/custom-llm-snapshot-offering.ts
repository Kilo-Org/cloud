import type { CustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { gatewaySettingsAllowCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/eligibility';
import { formatPricePerToken } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import {
  customLlmMayTrainOnPrompts,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';

/** A model added to the snapshot under a provider that may not exist upstream. */
export type SnapshotExtraModel = {
  model: OpenRouterModel;
  provider: { slug: string; name: string; training: boolean; retainsPrompts: boolean };
};

/**
 * The terms a custom LLM serves its model under, as the snapshot lists them. Custom LLMs are
 * assumed to retain prompts, and to train on them unless the model is paid and the definition
 * sets `may_train_on_prompts: false`.
 */
export async function buildCustomLlmSnapshotOffering({
  public_id,
  definition,
}: Pick<CustomLlm, 'public_id' | 'definition'>) {
  const isFree = await isFreeModel(public_id);
  const dataPolicy = {
    training: customLlmMayTrainOnPrompts(definition, isFree),
    retainsPrompts: true,
  };
  const shortRequestPricing = definition.pricing?.[0];
  const requiresOpenRouter = !gatewaySettingsAllowCustomLlm(definition, {
    openRouterDisabled: true,
    dataRegion: null,
  });
  return {
    endpoint: {
      is_free: isFree,
      pricing: shortRequestPricing
        ? {
            prompt: formatPricePerToken(shortRequestPricing.input),
            completion: formatPricePerToken(shortRequestPricing.output),
          }
        : { prompt: '0', completion: '0' },
      data_policy: dataPolicy,
      ...(requiresOpenRouter && { openrouter_required: true as const }),
    },
    providerFor: (slug: string): SnapshotExtraModel['provider'] => ({
      slug,
      name: normalizePublicInferenceProvider(slug).name,
      ...dataPolicy,
    }),
  };
}
