import type { NormalizedProvider } from '@kilocode/db/schema-types';
import {
  modelRetainsPrompts,
  modelTrains,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import type { ProviderRow } from './providersAndModels.types';

export function buildProviderRows(
  providers: readonly NormalizedProvider[],
  normalizeSlug?: (slug: string) => string
): ProviderRow[] {
  const rows: ProviderRow[] = [];
  for (const provider of providers) {
    const models = provider.models.filter(model => model.endpoint);
    if (!models.length) continue;

    // A protection applies provider-wide only when every listed offering has it.
    rows.push({
      providerSlug: normalizeSlug ? normalizeSlug(provider.slug) : provider.slug,
      providerDisplayName: provider.displayName,
      providerIcon: provider.icon,
      modelCount: models.length,
      trains: models.some(model => modelTrains(model, provider.dataPolicy.training)),
      retainsPrompts: models.some(model =>
        modelRetainsPrompts(model, provider.dataPolicy.retainsPrompts)
      ),
      headquarters: provider.headquarters,
      datacenters: provider.datacenters,
      byokOnly: provider.byokOnly,
    });
  }
  return rows.sort((a, b) => a.providerDisplayName.localeCompare(b.providerDisplayName));
}
