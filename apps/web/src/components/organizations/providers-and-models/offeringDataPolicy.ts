import type { NormalizedProvider } from '@kilocode/db/schema-types';
import {
  modelRetainsPrompts,
  modelTrains,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/** The data policy to show for a model at a provider. */
export function getOfferingDataPolicy(
  provider: Pick<NormalizedProvider, 'slug' | 'dataPolicy'>,
  model: NormalizedProvider['models'][number]
) {
  // Routers pick a provider per request, so the virtual provider's policy is only a placeholder.
  if (provider.slug === VIRTUAL_PROVIDER.slug) {
    return { trains: true, retainsPrompts: true, safetyRetention: false };
  }
  return {
    trains: modelTrains(model, provider.dataPolicy.training),
    retainsPrompts: modelRetainsPrompts(model, provider.dataPolicy.retainsPrompts),
    safetyRetention: model.endpoint?.data_policy?.safetyRetention === true,
  };
}
