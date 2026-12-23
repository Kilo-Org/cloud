import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  NO_KILO_BYOK_ONLY_OFFERINGS,
  type IsKiloByokOnlyOffering,
} from './kilo-byok-only-offerings';
import { getOfferingDataPolicy } from './offeringDataPolicy';
import type { ProviderRow } from './providersAndModels.types';

export function buildProviderRows(
  providers: readonly NormalizedProvider[],
  normalizeSlug?: (slug: string) => string,
  isKiloByokOnlyOffering: IsKiloByokOnlyOffering = NO_KILO_BYOK_ONLY_OFFERINGS
): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const provider of providers) {
    const models = provider.models.filter(model => model.endpoint);
    if (!models.length) continue;

    const providerSlug = normalizeSlug ? normalizeSlug(provider.slug) : provider.slug;
    const policies = models.map(model => getOfferingDataPolicy(provider, model));
    // A protection applies provider-wide only when every listed offering has it.
    rows.push({
      providerSlug,
      providerDisplayName: provider.displayName,
      providerIcon: provider.icon,
      modelCount: models.length,
      trains: policies.some(policy => policy.trains),
      retainsPrompts: policies.some(policy => policy.retainsPrompts),
      safetyRetention: policies.some(policy => policy.safetyRetention),
      headquarters: provider.headquarters,
      datacenters: provider.datacenters,
      byokOnly: provider.byokOnly,
      allModelsByokOnly: models.every(model =>
        isKiloByokOnlyOffering(normalizeModelId(model.slug), providerSlug)
      ),
      openRouterRequired: models.every(model => model.endpoint?.openrouter_required === true),
    });
  }
  return rows.sort((a, b) => a.providerDisplayName.localeCompare(b.providerDisplayName));
}
