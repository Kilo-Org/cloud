import type { CustomRouterDefinition } from '@kilocode/auto-routing-contracts';
import {
  addDirectByokCatalogAvailability,
  addUserByokAvailability,
  getEnabledByokProviders,
  type ByokOwner,
  type DirectByokCatalogServing,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { withoutUnservableByokOnlyModels } from '@kilocode/web-shared/lib/ai-gateway/catalog-visibility';
import {
  prepareClaudeBillingByokEligibility,
  tagClaudeBillingByokModels,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/byok-models';
import type { GrantedClaudeBillingConnectionLoader } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import {
  prepareOpenAiChatGptByokEligibility,
  tagOpenAiChatGptByokModels,
} from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/routing';
import type { OpenAiChatGptStoredConnectionLoader } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/store';
import type { EffectiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  getDirectByokCatalogServingForKeys,
  getDirectByokModels,
  type DirectByokModelListing,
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

/**
 * Lazy, request-scoped loaders an authorization check can share between the
 * personal catalog and the balance-check eligibility read. Every loader is
 * optional: callers that omit them keep the original reads and replica policies.
 */
export type PersonalCatalogSharedReads = {
  loadEnabledByokProviders?: (owner: ByokOwner) => Promise<EnabledByokProvider[]>;
  loadDirectByokModels?: (
    keys: readonly EnabledByokProvider[]
  ) => Promise<DirectByokModelListing[]>;
  loadDirectByokCatalogServing?: (
    keys: readonly EnabledByokProvider[],
    policy?: EffectiveOrganizationModelPolicy
  ) => Promise<DirectByokCatalogServing>;
  loadGrantedClaudeBillingConnection?: GrantedClaudeBillingConnectionLoader;
  loadOpenAiChatGptStoredConnection?: OpenAiChatGptStoredConnectionLoader;
};

/**
 * Merges the ChatGPT and Claude tagging passes in one traversal. Either pass
 * returns the input array by reference when it changed nothing, so that case
 * avoids allocating a copy and returns the other pass's result directly.
 */
function mergeConnectionTaggedModels<T>(base: T[], chatGptTagged: T[], claudeTagged: T[]): T[] {
  if (chatGptTagged === base) return claudeTagged;
  if (claudeTagged === base) return chatGptTagged;
  const merged = new Array<T>(base.length);
  for (let i = 0; i < base.length; i++) {
    merged[i] = claudeTagged[i] !== base[i] ? claudeTagged[i] : chatGptTagged[i];
  }
  return merged;
}

/** Mark the personal keys and connections that can serve the supplied catalog entries. */
export async function tagPersonalByokAvailability(
  userId: string,
  models: OpenRouterCatalogModel[],
  enabledKeys?: readonly EnabledByokProvider[],
  sharedReads?: PersonalCatalogSharedReads
) {
  const keys =
    enabledKeys ??
    (sharedReads?.loadEnabledByokProviders
      ? await sharedReads.loadEnabledByokProviders({ type: 'user', id: userId })
      : await getEnabledByokProviders(readDb, { type: 'user', id: userId }));
  const providerIds = keys.map(key => key.providerId);
  const [modelsWithKeys, directServing] = await Promise.all([
    addUserByokAvailability(models, providerIds),
    sharedReads?.loadDirectByokCatalogServing
      ? sharedReads.loadDirectByokCatalogServing(keys)
      : getDirectByokCatalogServingForKeys(keys),
  ]);
  const withKeys = addDirectByokCatalogAvailability(modelsWithKeys, directServing);
  const chatGptOwner = { kiloUserId: userId, organizationId: null };
  const claudeOwner = { kind: 'personal' as const, kiloUserId: userId };
  const [withChatGpt, withClaude] = await Promise.all([
    sharedReads?.loadOpenAiChatGptStoredConnection
      ? tagOpenAiChatGptByokModels(
          chatGptOwner,
          withKeys,
          sharedReads.loadOpenAiChatGptStoredConnection.bind(sharedReads)
        )
      : tagOpenAiChatGptByokModels(chatGptOwner, withKeys),
    sharedReads?.loadGrantedClaudeBillingConnection
      ? tagClaudeBillingByokModels(
          claudeOwner,
          withKeys,
          sharedReads.loadGrantedClaudeBillingConnection.bind(sharedReads)
        )
      : tagClaudeBillingByokModels(claudeOwner, withKeys),
  ]);
  return mergeConnectionTaggedModels(withKeys, withChatGpt, withClaude);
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
  const [withChatGpt, withClaude] = await Promise.all([
    chatGptEligibility.kind === 'active'
      ? chatGptEligibility.tagModels(withDirectCatalog)
      : Promise.resolve(withDirectCatalog),
    claudeEligibility.kind === 'active'
      ? claudeEligibility.tagModels(withDirectCatalog)
      : Promise.resolve(withDirectCatalog),
  ]);
  const withConnections = mergeConnectionTaggedModels(withDirectCatalog, withChatGpt, withClaude);
  const visible = await withoutUnservableByokOnlyModels(withConnections, undefined, revisionParts);
  const withAutoRouting = await addAutoRoutingModels(visible, revisionParts);
  return {
    kind: 'personalized',
    models: appendLocalFakeDeterministicCatalogModels(
      addCustomRouterModels(withAutoRouting.concat(byok.byokModels), customRouters)
    ),
  };
}
