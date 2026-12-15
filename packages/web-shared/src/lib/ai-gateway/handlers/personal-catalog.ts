import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getUserByokProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { tagClaudeBillingByokModels } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { tagOpenAiChatGptByokModels } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import { getDirectByokCatalogServing } from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import type { OpenRouterCatalogModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import { readDb } from '@kilocode/web-shared/lib/drizzle';

/** Mark the personal keys and connections that can serve the supplied catalog entries. */
export async function tagPersonalByokAvailability(
  userId: string,
  models: OpenRouterCatalogModel[]
) {
  const [providerIds, directServing] = await Promise.all([
    getUserByokProviderIds(readDb, userId),
    getDirectByokCatalogServing({ type: 'user', id: userId }),
  ]);
  const withKeys = addDirectByokCatalogAvailability(
    await addUserByokAvailability(models, providerIds),
    directServing
  );
  const withChatGpt = await tagOpenAiChatGptByokModels(
    { kiloUserId: userId, organizationId: null },
    withKeys
  );
  return tagClaudeBillingByokModels({ kind: 'personal', kiloUserId: userId }, withChatGpt);
}
