import { isAutoSmallFreeModel } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';
import { isFreeModel } from '@kilocode/web-shared/lib/ai-gateway/is-free-model';

/**
 * Gateway and catalog-mode BYOK keys skip models that are free to the user.
 * This includes the internal Auto Small fallback, which routes to a paid upstream model.
 */
export async function isFreeModelForRouting(modelId: string): Promise<boolean> {
  return isAutoSmallFreeModel(modelId) || (await isFreeModel(modelId));
}
