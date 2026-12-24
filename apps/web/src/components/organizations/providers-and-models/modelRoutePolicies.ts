import {
  OrganizationDataRegionSchema,
  type NormalizedProvider,
  type OrganizationDataRegion,
} from '@kilocode/db/schema-types';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  KILO_BYOK_ONLY_OFFERING_DESCRIPTION,
  type IsKiloByokOnlyOffering,
} from './kilo-byok-only-offerings';
import { getOfferingDataPolicy } from './offeringDataPolicy';
import { BYOK_ONLY_DESCRIPTION } from './PolicyPills';
import type { ModelRoutePolicy } from './providersAndModels.types';

/**
 * What holds for each model across its enabled providers. BYOK-only offerings do not count toward
 * the data policy or regions: the organization's key and its agreement with the provider govern
 * those requests.
 */
export function buildModelRoutePolicies(
  providers: readonly NormalizedProvider[],
  enabledProviderSlugs: ReadonlySet<string>,
  isKiloByokOnlyOffering: IsKiloByokOnlyOffering
): Map<string, ModelRoutePolicy> {
  const offeringsByModelId = new Map<
    string,
    Array<
      ReturnType<typeof getOfferingDataPolicy> & {
        openRouterRequired: boolean;
        byokOnly: boolean;
        providerByokOnly: boolean;
        inferenceRegions: OrganizationDataRegion[];
      }
    >
  >();
  for (const provider of providers) {
    const providerSlug = normalizeInferenceProviderId(provider.slug);
    if (!enabledProviderSlugs.has(providerSlug)) continue;
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const modelId = normalizeModelId(model.slug);
      const offerings = offeringsByModelId.get(modelId) ?? [];
      offerings.push({
        ...getOfferingDataPolicy(provider, model),
        openRouterRequired: model.endpoint.openrouter_required === true,
        byokOnly:
          provider.byokOnly === true ||
          isKiloByokOnlyOffering(getSnapshotModelVariantId(model), providerSlug),
        providerByokOnly: provider.byokOnly === true,
        inferenceRegions: model.endpoint.vercel_inference_regions ?? [],
      });
      offeringsByModelId.set(modelId, offerings);
    }
  }

  const policies = new Map<string, ModelRoutePolicy>();
  for (const [modelId, offerings] of offeringsByModelId) {
    const kiloRoutes = offerings.filter(offering => !offering.byokOnly);
    const byokRequired = kiloRoutes.length === 0;
    policies.set(modelId, {
      trains: byokRequired || kiloRoutes.some(offering => offering.trains),
      retainsPrompts: byokRequired || kiloRoutes.some(offering => offering.retainsPrompts),
      safetyRetention: kiloRoutes.some(offering => offering.safetyRetention),
      openRouterRequired: offerings.every(offering => offering.openRouterRequired),
      byokRequired,
      hasUnrestrictedRoute: kiloRoutes.some(offering => !offering.openRouterRequired),
      inferenceRegions: OrganizationDataRegionSchema.options.filter(region =>
        kiloRoutes.some(offering => offering.inferenceRegions.includes(region))
      ),
      ...(byokRequired && {
        byokDescription: offerings.some(offering => offering.providerByokOnly)
          ? BYOK_ONLY_DESCRIPTION
          : KILO_BYOK_ONLY_OFFERING_DESCRIPTION,
      }),
    });
  }
  return policies;
}
