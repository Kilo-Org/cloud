import {
  isPublicCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  customLlmMayTrainOnPrompts,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { formatPricePerToken } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { getManagedGatewayFromUrl } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';

/** A model added to the snapshot under a provider that may not exist upstream. */
export type SnapshotExtraModel = {
  model: OpenRouterModel;
  provider: { slug: string; name: string; noTraining: boolean; zdr: boolean };
};

/**
 * Lists each available public custom LLM under every inference provider it
 * declares. Public custom LLMs are assumed to retain prompts, and to train on
 * them unless the model is paid and the definition sets `may_train_on_prompts: false`.
 */
export async function buildPublicCustomLlmSnapshotModels(
  customLlms: readonly CustomLlm[],
  unavailableModelIds: ReadonlySet<string>,
  updatedAt: string
): Promise<SnapshotExtraModel[]> {
  const perModel = await Promise.all(
    customLlms.map(async ({ public_id, definition }): Promise<SnapshotExtraModel[]> => {
      if (!isPublicCustomLlm(definition) || unavailableModelIds.has(public_id.toLowerCase())) {
        return [];
      }
      const shortRequestPricing = definition.pricing?.[0];
      const isFree = await isFreeModel(public_id);
      const noTraining = !customLlmMayTrainOnPrompts(definition, isFree);
      const model: OpenRouterModel = {
        slug: normalizeModelId(public_id),
        name: definition.display_name,
        author: 'Other',
        description: definition.public.description,
        context_length: definition.context_length,
        input_modalities: definition.supports_image_input ? ['text', 'image'] : ['text'],
        output_modalities: ['text'],
        group: 'other',
        updated_at: updatedAt,
        endpoint: {
          provider_display_name: 'Other',
          is_free: isFree,
          pricing: shortRequestPricing
            ? {
                prompt: formatPricePerToken(shortRequestPricing.input),
                completion: formatPricePerToken(shortRequestPricing.output),
              }
            : { prompt: '0', completion: '0' },
          data_policy: { noTraining, zdr: false },
          ...(getManagedGatewayFromUrl(definition.base_url) === 'openrouter' && {
            openrouter_required: true as const,
          }),
        },
      };
      return [...new Set(definition.public.inference_providers)].map(slug => ({
        model,
        provider: {
          slug,
          name: normalizePublicInferenceProvider(slug).name,
          noTraining,
          zdr: false,
        },
      }));
    })
  );
  return perModel.flat();
}
