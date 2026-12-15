import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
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

/** Catalog-mode keys serve current catalog ids, excluding Auto Small's internal fallback. */
export async function isByokServableCatalogModelId(modelId: string): Promise<boolean> {
  return !isAutoSmallFreeModel(modelId) && (await isKiloCatalogModelId(modelId));
}
