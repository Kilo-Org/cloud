import * as z from 'zod';
import {
  fromCatalogModelDataPolicy,
  fromCatalogProviderDataPolicy,
  OrganizationDataRegionSchema,
  type OpenRouterModel,
  type StoredModelsByProvider,
} from '@kilocode/db/schema-types';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { getOfferingDataPolicy } from '@/components/organizations/providers-and-models/offeringDataPolicy';
import { getOfferingPricing } from '@/components/organizations/providers-and-models/offeringPricing';

/**
 * The provider/model pricing and data-policy details a client renders in its
 * model and provider detail sheets: the same per-offering prices and policy
 * guarantees the web providers-and-models page derives from the
 * `/api/openrouter/models-by-provider` catalog, projected here so a client
 * that cannot read that REST catalog (the mobile app) shows identical values.
 *
 * This is the global gateway catalog only. It carries no user or organization
 * data: organization-specific rules (enabled providers, allowed models, and
 * the Kilo BYOK-only provider rules) stay on their organization procedures,
 * so `byokOnly` names only providers that serve an organization's own keys
 * by construction.
 */
export const ModelProviderDetailsOutput = z.object({
  providers: z.array(
    z.object({
      slug: z.string(),
      displayName: z.string(),
      headquarters: z.string().optional(),
      byokOnly: z.boolean(),
      noTraining: z.boolean(),
      zdr: z.boolean(),
      icon: z
        .object({
          url: z.string(),
          className: z.string().optional(),
          treatment: z.string().optional(),
          darkUrl: z.string().optional(),
        })
        .optional(),
      models: z.array(
        z.object({
          modelId: z.string(),
          variantId: z.string(),
          modelName: z.string(),
          description: z.string(),
          author: z.string(),
          contextLength: z.number(),
          inputModalities: z.array(z.string()),
          outputModalities: z.array(z.string()),
          promptPrice: z.string(),
          completionPrice: z.string(),
          noTraining: z.boolean(),
          zdr: z.boolean(),
          safetyRetention: z.boolean(),
          openRouterRequired: z.boolean(),
          inferenceRegions: z.array(OrganizationDataRegionSchema),
        })
      ),
    })
  ),
});

export type ModelProviderDetails = z.infer<typeof ModelProviderDetailsOutput>;

/**
 * Projects the stored catalog snapshot into {@link ModelProviderDetails}.
 *
 * The stored snapshot keeps OpenRouter's catalog policy names, where `true`
 * is a risk; the `fromCatalog*` conversions turn them into the guarantees
 * (`noTraining`, `zdr`) every client renders, matching the parse the web
 * catalog page applies to the same body. A `null` snapshot means no catalog
 * has been stored yet; the caller then shows no providers rather than
 * failing, as `models.providerNames` does.
 */
export function modelProviderDetails(
  snapshot: StoredModelsByProvider | null
): ModelProviderDetails {
  if (!snapshot) return { providers: [] };

  const providers = snapshot.providers.map(provider => {
    const dataPolicy = fromCatalogProviderDataPolicy(provider.dataPolicy);
    const models: ModelProviderDetails['providers'][number]['models'] = [];
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const parsedModel: OpenRouterModel = {
        ...model,
        endpoint: {
          ...model.endpoint,
          data_policy: model.endpoint.data_policy
            ? fromCatalogModelDataPolicy(model.endpoint.data_policy)
            : model.endpoint.data_policy,
        },
      };
      models.push({
        modelId: normalizeModelId(model.slug),
        variantId: getSnapshotModelVariantId(parsedModel),
        modelName: model.name,
        description: model.description,
        author: model.author,
        contextLength: model.context_length,
        inputModalities: model.input_modalities,
        outputModalities: model.output_modalities,
        ...getOfferingPricing(model.endpoint.pricing, model.output_modalities),
        ...getOfferingDataPolicy({ slug: provider.slug, dataPolicy }, parsedModel),
        openRouterRequired: model.endpoint.openrouter_required === true,
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
      });
    }
    return {
      slug: normalizeInferenceProviderId(provider.slug),
      displayName: provider.displayName,
      ...(provider.headquarters !== undefined && { headquarters: provider.headquarters }),
      byokOnly: provider.byokOnly === true,
      noTraining: dataPolicy.noTraining,
      zdr: dataPolicy.zdr,
      ...(provider.icon !== undefined && { icon: provider.icon }),
      models,
    };
  });

  // Code-unit order, not `localeCompare`, so the list a client renders does
  // not depend on the server's locale (as `providerDisplayNames` orders).
  providers.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return { providers };
}
