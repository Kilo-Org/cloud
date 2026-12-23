import type { OpenRouterModelsResponse } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { addAutoRoutingModels } from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';

/**
 * The organization catalog as listing callers receive it: load the
 * organization's available models, then apply auto-routing composition.
 */
export async function loadOrganizationModelCatalog(
  load: () => Promise<OpenRouterModelsResponse>
): Promise<OpenRouterModelsResponse> {
  const result = await load();
  return { ...result, data: await addAutoRoutingModels(result.data) };
}
