import type { NormalizedProvider } from '@kilocode/db/schema-types';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import { normalizeInferenceProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  VIRTUAL_PROVIDER,
  withoutVirtualProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/**
 * The models a policy grants through its selected providers, with the names of those providers.
 * For display only: these models are not part of the policy's model list.
 *
 * Follows `getEffectiveModelDecision`: a BYOK-only provider grants nothing on Kilo's own routes,
 * and routers need a selected provider besides the virtual one.
 */
export function getProviderGrants(
  providers: readonly NormalizedProvider[],
  selectedProviders: ReadonlySet<string>
): Map<string, string[]> {
  const grants = new Map<string, string[]>();
  const hasRealProvider = withoutVirtualProvider([...selectedProviders]).length > 0;
  for (const provider of providers) {
    const slug = normalizeInferenceProviderId(provider.slug);
    if (provider.byokOnly || !selectedProviders.has(slug)) continue;
    if (slug === VIRTUAL_PROVIDER.slug && !hasRealProvider) continue;
    for (const model of provider.models) {
      if (!model.endpoint) continue;
      const modelId = normalizeModelId(model.slug);
      const names = grants.get(modelId) ?? [];
      if (!names.includes(provider.displayName)) names.push(provider.displayName);
      grants.set(modelId, names);
    }
  }
  return grants;
}
