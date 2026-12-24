import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  getAutoSmallModelOverrideForCatalog,
  type AutoSmallModelContext,
} from '@kilocode/web-shared/lib/ai-gateway/auto-small-model-override';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';

/**
 * The organization catalog as listing callers receive it: load the
 * organization's available models, then apply auto-routing composition.
 */
export async function loadOrganizationModelCatalog(
  load: () => Promise<OpenRouterModelsResponse>,
  /** Whose kilo-auto/small model to advertise. */
  context: AutoSmallModelContext
): Promise<OpenRouterModelsResponse> {
  const [result, small] = await Promise.all([load(), getAutoSmallModelOverrideForCatalog(context)]);
  return { ...result, data: await addAutoRoutingModels(result.data, undefined, small.override) };
}
