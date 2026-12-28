import type { NormalizedProvider } from '@kilocode/db/schema-types';
import {
  NO_KILO_BYOK_ONLY_OFFERINGS,
  type IsKiloByokOnlyOffering,
} from '@/components/organizations/providers-and-models/kilo-byok-only-offerings';
import {
  getSnapshotModelVariantId,
  normalizeModelId,
} from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  VIRTUAL_PROVIDER,
  withoutVirtualProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

function grantLabel(displayName: string, byokOnly: boolean, variants: ReadonlySet<string>) {
  const limits = [
    byokOnly && 'BYOK',
    !variants.has('standard') && `${[...variants].map(variant => `:${variant}`).join(', ')} only`,
  ].filter(Boolean);
  return limits.length > 0 ? `${displayName} (${limits.join(', ')})` : displayName;
}

/** Routers pick a real provider per request, so the virtual provider grants nothing by itself. */
export function isVirtualProviderAlone(selectedProviders: ReadonlySet<string>): boolean {
  return (
    selectedProviders.has(VIRTUAL_PROVIDER.slug) &&
    withoutVirtualProvider([...selectedProviders]).length === 0
  );
}

/**
 * The models a policy grants through its selected providers, with labels for those providers.
 * For display only: these models are not part of the policy's model list.
 *
 * A label names the limits of the grant: BYOK-only offerings need the organization's own key, and
 * some providers serve only certain variants of a model.
 */
export function getProviderGrants(
  providers: readonly NormalizedProvider[],
  selectedProviders: ReadonlySet<string>,
  isKiloByokOnlyOffering: IsKiloByokOnlyOffering = NO_KILO_BYOK_ONLY_OFFERINGS
): Map<string, string[]> {
  const grants = new Map<string, string[]>();
  if (isVirtualProviderAlone(selectedProviders)) return grants;
  for (const provider of providers) {
    const slug = normalizeInferenceProviderId(provider.slug);
    if (!selectedProviders.has(slug)) continue;
    const variantsByModel = new Map<string, Set<string>>();
    // A variant can be served with Kilo credits while a rule makes another one BYOK only.
    const modelsWithKiloRoute = new Set<string>();
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const modelId = normalizeModelId(model.slug);
      const variants = variantsByModel.get(modelId) ?? new Set();
      variantsByModel.set(modelId, variants.add(model.endpoint.variant || 'standard'));
      if (!provider.byokOnly && !isKiloByokOnlyOffering(getSnapshotModelVariantId(model), slug))
        modelsWithKiloRoute.add(modelId);
    }
    for (const [modelId, variants] of variantsByModel) {
      const byokOnly = !modelsWithKiloRoute.has(modelId);
      const label = grantLabel(provider.displayName, byokOnly, variants);
      grants.set(modelId, [...(grants.get(modelId) ?? []), label]);
    }
  }
  return grants;
}
