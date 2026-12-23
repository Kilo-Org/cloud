import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  VIRTUAL_PROVIDER,
  withoutVirtualProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

function grantLabel(provider: NormalizedProvider, model: NormalizedProvider['models'][number]) {
  const variant = model.endpoint?.variant;
  const limits = [
    provider.byokOnly && 'BYOK',
    variant && variant !== 'standard' && `:${variant} only`,
  ].filter(Boolean);
  return limits.length > 0
    ? `${provider.displayName} (${limits.join(', ')})`
    : provider.displayName;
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
 * A label names the limits access evaluation applies: a BYOK-only provider grants a model only
 * through the organization's own key, and some providers serve only one variant of a model.
 */
export function getProviderGrants(
  providers: readonly NormalizedProvider[],
  selectedProviders: ReadonlySet<string>
): Map<string, string[]> {
  const grants = new Map<string, string[]>();
  if (isVirtualProviderAlone(selectedProviders)) return grants;
  for (const provider of providers) {
    if (!selectedProviders.has(normalizeInferenceProviderId(provider.slug))) continue;
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const modelId = normalizeModelId(model.slug);
      grants.set(modelId, [...(grants.get(modelId) ?? []), grantLabel(provider, model)]);
    }
  }
  return grants;
}
