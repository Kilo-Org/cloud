import { isKiloFundedModel } from '@kilocode/web-shared/lib/ai-gateway/kilo-funded-model';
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
  return (await lookupKiloCatalogModel(modelId)) === true;
}

/** Null means neither gateway confirmed the listing and at least one catalog is incomplete. */
async function lookupKiloCatalogModel(modelId: string): Promise<boolean | null> {
  let incomplete = false;
  const openRouter = await isValidOpenRouterModelId(modelId, () => {
    incomplete = true;
  });
  if (openRouter && !incomplete) return true;
  if ((await getVercelLanguageModelIdsFromDatabase()).size === 0) return null;
  if (await isValidVercelModelId(modelId)) return true;
  return incomplete ? null : false;
}

/**
 * Whether a catalog-mode key may serve `modelId`: like a gateway key, it never takes over a model
 * Kilo funds (free, or the Kilo-funded auto-small fallback), and it serves only current catalog ids,
 * as the catalog can drift between syncs.
 */
export async function isByokServableCatalogModelId(modelId: string): Promise<boolean> {
  return (await lookupByokCatalogModel(modelId)) === true;
}

export async function lookupByokCatalogModel(modelId: string): Promise<boolean | null> {
  return !(await isKiloFundedModel(modelId)) && (await lookupKiloCatalogModel(modelId));
}
