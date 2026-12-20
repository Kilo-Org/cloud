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
  const [withChatGpt, withClaude] = await Promise.all([
    tagOpenAiChatGptByokModels({ kiloUserId: userId, organizationId: null }, withKeys),
    tagClaudeBillingByokModels({ kind: 'personal', kiloUserId: userId }, withKeys),
  ]);
  return mergeByokAvailability(withKeys, withChatGpt, withClaude);
}

/**
 * Merges independent tagger results over the same input catalog. When at most one
 * tagger changed models, its result is already the merged list and is returned
 * as-is; otherwise only the differing object references are carried into one new
 * array, leaving the input and every unchanged model untouched.
 */
function mergeByokAvailability<T, R1 extends T[], R2 extends T[]>(
  input: T[],
  chatGpt: R1,
  claude: R2
): T[] {
  if (chatGpt === input) return claude === input ? input : claude;
  if (claude === input) return chatGpt;
  const merged = input.slice();
  let changed = false;
  for (let i = 0; i < input.length; i++) {
    const selected = chatGpt[i] !== input[i] ? chatGpt[i] : claude[i];
    if (selected !== input[i]) {
      merged[i] = selected;
      changed = true;
    }
  }
  return changed ? merged : input;
}
