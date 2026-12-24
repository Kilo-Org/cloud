import {
  isPublicCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import {
  buildCustomLlmSnapshotOffering,
  type SnapshotExtraModel,
} from '@/lib/providers/openrouter/custom-llm-snapshot-offering';

/** Lists each available public custom LLM under every inference provider it declares. */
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
      const { endpoint, providerFor } = await buildCustomLlmSnapshotOffering({
        public_id,
        definition,
      });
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
        endpoint: { provider_display_name: 'Other', ...endpoint },
      };
      return [...new Set(definition.public.inference_providers)].map(slug => ({
        model,
        provider: providerFor(slug),
      }));
    })
  );
  return perModel.flat();
}
