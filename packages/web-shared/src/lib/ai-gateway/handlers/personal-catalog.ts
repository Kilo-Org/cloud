import type { CustomRouterDefinition } from '@kilocode/auto-routing-contracts';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getEnabledByokProviders,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import { prepareClaudeBillingByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import { prepareOpenAiChatGptByokEligibility } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import {
  getDirectByokCatalogServingForKeys,
  getDirectByokModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import type {
  OpenRouterCatalogModel,
  OpenRouterModelsResponse,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/catalog-schemas';
import {
  addAutoRoutingModels,
  addCustomRouterModels,
} from '@kilocode/web-shared/lib/ai-gateway/auto-routing-models';
import { appendLocalFakeDeterministicCatalogModels } from '@kilocode/web-shared/lib/ai-gateway/local-fake-llm';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import type { ModelStatsLoadClient } from '@kilocode/web-shared/lib/model-stats/model-stats-cache';
import { usableCustomRouters } from './organization-catalog';

/** Mark the personal keys and connections that can serve the supplied catalog entries. */
export async function tagPersonalByokAvailability(
  userId: string,
  models: OpenRouterCatalogModel[],
  enabledKeys?: readonly EnabledByokProvider[]
) {
  const keysPromise =
    enabledKeys !== undefined
      ? Promise.resolve(enabledKeys)
      : getEnabledByokProviders(readDb, { type: 'user', id: userId });
  const [keys, chatGptEligibility, claudeEligibility] = await Promise.all([
    keysPromise,
    prepareOpenAiChatGptByokEligibility({ kiloUserId: userId, organizationId: null }),
    prepareClaudeBillingByokEligibility({ kind: 'personal', kiloUserId: userId }),
  ]);
  const providerIds = keys.map(key => key.providerId);
  const [modelsWithKeys, directServing] = await Promise.all([
    addUserByokAvailability(models, providerIds),
    getDirectByokCatalogServingForKeys(keys),
  ]);
  const withKeys = addDirectByokCatalogAvailability(modelsWithKeys, directServing);
  const withChatGpt =
    chatGptEligibility.kind === 'active' ? await chatGptEligibility.tagModels(withKeys) : withKeys;
  return claudeEligibility.kind === 'active'
    ? await claudeEligibility.tagModels(withChatGpt)
    : withChatGpt;
}

/**
 * The personal catalog work before Enkrypt publication. `unpersonalized` is the
 * provable fast path where no caller-specific edit applies: the signed-in base
 * still carries `hasUserByokAvailable: false`, so it never shares a cache entry
 * with the anonymous catalog, and the REST handler may cache its serialized
 * body. `passthrough` is an unexpected upstream catalog shape returned as-is.
 */
export type PersonalCatalogPreparation =
  | { kind: 'passthrough'; response: OpenRouterModelsResponse }
  | {
      kind: 'unpersonalized';
      catalog: OpenRouterCatalogModel[];
      models: OpenRouterCatalogModel[];
      revisionParts: unknown[];
    }
  | { kind: 'personalized'; models: OpenRouterCatalogModel[] };

/**
 * Runs the personal catalog's independent reads in one pass: the enhanced
 * catalog, the caller's keys and direct BYOK serving (chained as soon as keys
 * settle), usable custom routers, and both connection eligibility checks. The
 * returned model list has the exact transformation order preserved.
 */
export async function preparePersonalModelList(params: {
  user: { id: string };
  countryCode: string | null;
  fromDb?: ModelStatsLoadClient;
  endpoint?: string;
}): Promise<PersonalCatalogPreparation> {
  const { user, countryCode, fromDb = readDb, endpoint = 'openrouter/models' } = params;

  const catalogPromise = getEnhancedOpenRouterModels({
    countryCode,
    fromDb,
    includeEnkrypt: false,
  });
  const byokPromise = getEnabledByokProviders(readDb, { type: 'user', id: user.id }).then(keys =>
    Promise.all([getDirectByokModels(keys), getDirectByokCatalogServingForKeys(keys)]).then(
      ([byokModels, directServing]) => ({ keys, byokModels, directServing })
    )
  );
  const customRoutersPromise = usableCustomRouters({
    userId: user.id,
    organizationId: null,
    endpoint,
    requireLookup: true,
  }).then(
    routers => ({ routers, lookupSucceeded: true as const }),
    () => ({
      routers: [] as CustomRouterDefinition[],
      lookupSucceeded: false as const,
    })
  );
  const chatGptPromise = prepareOpenAiChatGptByokEligibility({
    kiloUserId: user.id,
    organizationId: null,
  });
  const claudePromise = prepareClaudeBillingByokEligibility({
    kind: 'personal',
    kiloUserId: user.id,
  });

  const auxPromise = Promise.all([
    byokPromise,
    customRoutersPromise,
    chatGptPromise,
    claudePromise,
  ]);
  // Prevent unhandled rejections if `catalogPromise` rejects or returns a
  // passthrough payload before `auxPromise` is awaited.
  void auxPromise.catch(() => undefined);

  const data = await catalogPromise;
  if (!Array.isArray(data.data)) return { kind: 'passthrough', response: data };

  const [byok, customRoutersResult, chatGptEligibility, claudeEligibility] = await auxPromise;

  const customRouters = customRoutersResult.routers;
  const providerIds = byok.keys.map(key => key.providerId);
  const modelsWithKeys = await addUserByokAvailability(data.data, providerIds);
  const revisionParts: unknown[] = [];

  const unpersonalized =
    byok.keys.length === 0 &&
    byok.byokModels.length === 0 &&
    byok.directServing.size === 0 &&
    customRoutersResult.lookupSucceeded &&
    customRouters.length === 0 &&
    chatGptEligibility.kind === 'inactive' &&
    claudeEligibility.kind === 'inactive';

  if (unpersonalized) {
    const visible = await withoutUnservableByokOnlyModels(modelsWithKeys, undefined, revisionParts);
    const models = await addAutoRoutingModels(visible, revisionParts);
    return {
      kind: 'unpersonalized',
      catalog: data.data,
      models: appendLocalFakeDeterministicCatalogModels(
        addCustomRouterModels(models, customRouters)
      ),
      revisionParts,
    };
  }

  const withDirectCatalog = addDirectByokCatalogAvailability(modelsWithKeys, byok.directServing);
  const withChatGpt =
    chatGptEligibility.kind === 'active'
      ? await chatGptEligibility.tagModels(withDirectCatalog)
      : withDirectCatalog;
  const withClaude =
    claudeEligibility.kind === 'active'
      ? await claudeEligibility.tagModels(withChatGpt)
      : withChatGpt;
  const visible = await withoutUnservableByokOnlyModels(withClaude, undefined, revisionParts);
  const withAutoRouting = await addAutoRoutingModels(visible, revisionParts);
  return {
    kind: 'personalized',
    models: appendLocalFakeDeterministicCatalogModels(
      addCustomRouterModels(withAutoRouting.concat(byok.byokModels), customRouters)
    ),
  };
}
