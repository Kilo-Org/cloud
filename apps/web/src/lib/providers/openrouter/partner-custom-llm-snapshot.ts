import {
  isPartnerCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  buildCustomLlmSnapshotOffering,
  type SnapshotExtraModel,
} from '@/lib/providers/openrouter/custom-llm-snapshot-offering';
import type { ProviderModelData } from '@/lib/providers/openrouter/inject-vercel-models';

/**
 * The catalog model of each partner whose provider does not list it yet, with the partner's pricing
 * and data policy. A model the provider already lists only loses its `openrouter_required` flag when
 * the partner serves it without OpenRouter. A partner of a model no provider lists is left out: the model is a virtual
 * router or gone from the catalog.
 */
export async function buildPartnerSnapshotModels(
  customLlms: readonly CustomLlm[],
  providerModelData: ProviderModelData
): Promise<SnapshotExtraModel[]> {
  const extraModels: SnapshotExtraModel[] = [];
  for (const { public_id, definition } of customLlms.filter(isPartnerCustomLlm)) {
    const catalogModel = providerModelData
      .flatMap(data => data.models)
      .find(model => getSnapshotModelVariantId(model) === public_id.toLowerCase());
    if (!catalogModel) continue;

    const slug = definition.partner.inference_provider;
    const { endpoint, providerFor } = await buildCustomLlmSnapshotOffering({
      public_id,
      definition,
    });
    const listedModels = providerModelData
      .filter(({ provider }) => normalizeInferenceProviderId(provider.slug) === slug)
      .flatMap(({ models }) => models)
      .filter(model => model.slug === catalogModel.slug);
    if (listedModels.length > 0) {
      const listed = listedModels.find(
        model => getSnapshotModelVariantId(model) === public_id.toLowerCase()
      );
      // The partner serves the listed model without OpenRouter.
      if (listed?.endpoint && !endpoint.openrouter_required) {
        delete listed.endpoint.openrouter_required;
      }
      continue;
    }

    const provider = providerFor(slug);
    extraModels.push({
      model: {
        ...catalogModel,
        endpoint: {
          provider_display_name: provider.name,
          variant: catalogModel.endpoint?.variant,
          ...endpoint,
        },
      },
      provider,
    });
  }
  return extraModels;
}
