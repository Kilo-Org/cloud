import type { NormalizedProvider } from '@kilocode/db/schema-types';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  NO_KILO_BYOK_ONLY_OFFERINGS,
  type IsKiloByokOnlyOffering,
} from './kilo-byok-only-offerings';
import { getOfferingDataPolicy } from './offeringDataPolicy';
import type { ProviderRow } from './providersAndModels.types';

/**
 * With `enabledModelIds`, the data policy covers only those models, and a provider without any
 * reports no protection. Without it, the policy covers every model the provider offers.
 */
export function buildProviderRows(
  providers: readonly NormalizedProvider[],
  normalizeSlug?: (slug: string) => string,
  isKiloByokOnlyOffering: IsKiloByokOnlyOffering = NO_KILO_BYOK_ONLY_OFFERINGS,
  enabledModelIds?: ReadonlySet<string>
): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const provider of providers) {
    const models = provider.models.filter(model => model.endpoint);
    if (!models.length) continue;

    const providerSlug = normalizeSlug ? normalizeSlug(provider.slug) : provider.slug;
    const isByokOnly = (model: (typeof models)[number]) =>
      isKiloByokOnlyOffering(getSnapshotModelVariantId(model), providerSlug);
    const policies = models
      .filter(model => !enabledModelIds || enabledModelIds.has(normalizeModelId(model.slug)))
      .map(model => getOfferingDataPolicy(provider, model));
    // A protection is reported only when every covered offering has it.
    rows.push({
      providerSlug,
      providerDisplayName: provider.displayName,
      providerIcon: provider.icon,
      modelCount: models.length,
      trains: !policies.length || policies.some(policy => policy.trains),
      retainsPrompts: !policies.length || policies.some(policy => policy.retainsPrompts),
      safetyRetention: policies.some(policy => policy.safetyRetention),
      headquarters: provider.headquarters,
      datacenters: provider.datacenters,
      byokOnly: provider.byokOnly,
      allModelsByokOnly: models.every(isByokOnly),
      hasUnrestrictedRoute:
        !provider.byokOnly &&
        models.some(model => !isByokOnly(model) && model.endpoint?.openrouter_required !== true),
      openRouterRequired: models.every(model => model.endpoint?.openrouter_required === true),
    });
  }
  return rows.sort((a, b) => a.providerDisplayName.localeCompare(b.providerDisplayName));
}
