import { isFreeModelForRouting } from '@kilocode/web-shared/lib/ai-gateway/is-free-model-for-routing';
import {
  getVercelLanguageModelIdsFromDatabase,
  isValidOpenRouterModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { isValidVercelModelId } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel';

/**
 * Whether `modelId` is a current Kilo catalog id: an OpenRouter id, or the OpenRouter-style id the
 * catalog lists a model under that only Vercel AI Gateway serves. Unlike `isValidVercelModelId`,
 * an unavailable Vercel model list admits no Vercel-only id.
 */
export async function isKiloCatalogModelId(modelId: string): Promise<boolean> {
  if (await isValidOpenRouterModelId(modelId)) return true;
  return (
    (await getVercelLanguageModelIdsFromDatabase()).size > 0 &&
    (await isValidVercelModelId(modelId))
  );
}

/**
 * Like gateway keys, catalog-mode keys skip free models. They also require a current
 * catalog id because the catalog can drift between syncs.
 */
export async function isByokServableCatalogModelId(modelId: string): Promise<boolean> {
  return !(await isFreeModelForRouting(modelId)) && (await isKiloCatalogModelId(modelId));
}
