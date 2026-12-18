import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getEnabledByokProviders,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { tagOpenAiChatGptByokModels } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { getDirectByokCatalogServingForKeys } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

/** Mark the personal keys and connections that can serve the supplied catalog entries. */
export async function tagPersonalByokAvailability(
  userId: string,
  models: OpenRouterCatalogModel[],
  enabledKeys?: readonly EnabledByokProvider[]
) {
  const keys = enabledKeys ?? (await getEnabledByokProviders(readDb, { type: 'user', id: userId }));
  const providerIds = keys.map(key => key.providerId);
  const [modelsWithKeys, directServing] = await Promise.all([
    addUserByokAvailability(models, providerIds),
    getDirectByokCatalogServingForKeys(keys),
  ]);
  const withKeys = addDirectByokCatalogAvailability(modelsWithKeys, directServing);
  const withChatGpt = await tagOpenAiChatGptByokModels(
    { kiloUserId: userId, organizationId: null },
    withKeys
  );
  return tagClaudeBillingByokModels({ kind: 'personal', kiloUserId: userId }, withChatGpt);
}
