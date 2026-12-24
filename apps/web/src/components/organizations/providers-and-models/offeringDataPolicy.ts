import type { NormalizedProvider } from '@kilocode/db/schema-types';
import {
  modelHasNoTraining,
  modelHasZdr,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/model-data-policy';
import { VIRTUAL_PROVIDER } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';

/** The data policy to show for a model at a provider. */
export function getOfferingDataPolicy(
  provider: Pick<NormalizedProvider, 'slug' | 'dataPolicy'>,
  model: NormalizedProvider['models'][number]
) {
  // Routers pick a provider per request, so the virtual provider's policy is only a placeholder.
  if (provider.slug === VIRTUAL_PROVIDER.slug) {
    return { noTraining: false, zdr: false, safetyRetention: false };
  }
  return {
    noTraining: modelHasNoTraining(model, provider.dataPolicy.noTraining),
    zdr: modelHasZdr(model, provider.dataPolicy.zdr),
    safetyRetention: model.endpoint?.data_policy?.safetyRetention === true,
  };
}
