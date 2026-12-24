import {
  isPartnerCustomLlm,
  type CustomLlm,
} from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { formatPricePerToken } from '@kilocode/web-shared/lib/ai-gateway/custom-pricing.constants';
import {
  customLlmMayTrainOnPrompts,
  isFreeModel,
} from '@kilocode/web-shared/lib/ai-gateway/is-free-model';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { getManagedGatewayFromUrl } from '@kilocode/web-shared/lib/ai-gateway/providers/organization-gateway-settings';
import type { ProviderModelData } from '@/lib/providers/openrouter/inject-vercel-models';
import type { SnapshotExtraModel } from '@/lib/providers/openrouter/public-custom-llm-snapshot';
import { normalizePublicInferenceProvider } from '@/lib/public-inference-provider';

/**
 * The catalog model of each partner whose provider does not list it yet, with the partner's pricing
 * and data policy. A partner of a model no provider lists is left out: the model is a virtual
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
    const isListed = providerModelData.some(
      ({ provider, models }) =>
        normalizeInferenceProviderId(provider.slug) === slug &&
        models.some(model => model.slug === catalogModel.slug)
    );
    if (isListed) continue;

    const { name } = normalizePublicInferenceProvider(slug);
    const isFree = await isFreeModel(public_id);
    const training = customLlmMayTrainOnPrompts(definition, isFree);
    const [shortRequestPricing] = definition.pricing;
    extraModels.push({
      model: {
        ...catalogModel,
        endpoint: {
          provider_display_name: name,
          variant: catalogModel.endpoint?.variant,
          is_free: isFree,
          pricing: {
            prompt: formatPricePerToken(shortRequestPricing.input),
            completion: formatPricePerToken(shortRequestPricing.output),
          },
          data_policy: { training, retainsPrompts: true },
          ...(getManagedGatewayFromUrl(definition.base_url) === 'openrouter' && {
            openrouter_required: true as const,
          }),
        },
      },
      provider: { slug, name, training, retainsPrompts: true },
    });
  }
  return extraModels;
}
