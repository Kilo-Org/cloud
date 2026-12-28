import { readDb } from '@kilocode/web-shared/lib/drizzle';
import {
  getOrganizationByokProviderIds,
  hasInferenceProviderUserByokForModel,
  type DirectByokCatalogServing,
  type EnabledByokProvider,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  getDirectByokCatalogModelIds,
  getDirectByokCatalogServing,
  getDirectByokCatalogServingForKeys,
  type DirectByokCatalogServingCheck,
  type DirectByokPolicyTarget,
} from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok';
import { isCustomLlm } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import {
  allowsInferenceProviderUserByok,
  getEffectiveModelDecision,
  isModelAllowedForProviderKey,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import { createBatchedProviderLookup } from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import type { ProviderLookup } from '@kilocode/web-shared/lib/model-allow.server';

/**
 * Whether `policy` admits `modelId` served by the organization's catalog-mode direct BYOK key with
 * policy target `target`: checked against the key's provider alone (see
 * `isModelAllowedForProviderKey`), or, for the organization's own private provider, which provider
 * allow-lists cannot name, against its model policy alone (see `allowsInferenceProviderUserByok`).
 */
export async function isModelAllowedForDirectByokKey(
  policy: EffectiveOrganizationModelPolicy,
  modelId: string,
  target: DirectByokPolicyTarget,
  providerLookup?: ProviderLookup
): Promise<boolean> {
  return target.kind === 'provider'
    ? isModelAllowedForProviderKey(policy, modelId, target.providerSlug, providerLookup)
    : allowsInferenceProviderUserByok(
        await getEffectiveModelDecision(policy, modelId, providerLookup)
      );
}

function catalogServingCheckForModels(
  policy: EffectiveOrganizationModelPolicy,
  catalogModelIds: readonly string[]
): DirectByokCatalogServingCheck {
  const providerLookup = createBatchedProviderLookup(catalogModelIds);
  const customLlmChecks = new Map<string, Promise<boolean>>();
  const isCustom = (modelId: string) => {
    let check = customLlmChecks.get(modelId);
    if (!check) {
      check = isCustomLlm(modelId);
      customLlmChecks.set(modelId, check);
    }
    return check;
  };
  return async (catalogModelId, target) =>
    !(await isCustom(catalogModelId)) &&
    (await isModelAllowedForDirectByokKey(policy, catalogModelId, target, providerLookup));
}

/** Admits a catalog-mode key as `getProvider` routes it; see `getAllowedDirectByokCatalogModelIds`. */
function allowedCatalogServing(
  policy: EffectiveOrganizationModelPolicy
): DirectByokCatalogServingCheck {
  const check = catalogServingCheckForModels(policy, []);
  check.forCatalogModels = catalogModelIds => catalogServingCheckForModels(policy, catalogModelIds);
  return check;
}

/**
 * The catalog ids the organization's catalog-mode direct BYOK keys and private providers serve under
 * `policy`, as `getProvider` routes them: an id counts when the policy admits it for a key that
 * serves it (see `isModelAllowedForDirectByokKey`), whatever it decides for Kilo's routes. An id a
 * custom LLM owns does not count, because `getProvider` serves the custom LLM first.
 */
export async function getAllowedDirectByokCatalogModelIds(
  organizationId: string,
  policy: EffectiveOrganizationModelPolicy
): Promise<ReadonlySet<string>> {
  return getDirectByokCatalogModelIds(
    { type: 'organization', id: organizationId },
    allowedCatalogServing(policy)
  );
}

/** `getAllowedDirectByokCatalogModelIds` with the keys that serve each id. */
export async function getAllowedDirectByokCatalogServing(
  organizationId: string,
  policy: EffectiveOrganizationModelPolicy,
  enabledKeys?: readonly EnabledByokProvider[]
): Promise<DirectByokCatalogServing> {
  const isServingAllowed = allowedCatalogServing(policy);
  return enabledKeys
    ? getDirectByokCatalogServingForKeys(enabledKeys, isServingAllowed)
    : getDirectByokCatalogServing({ type: 'organization', id: organizationId }, isServingAllowed);
}

/**
 * The models among `modelIds` that the organization's provider keys sent through Vercel serve
 * although the provider allow-list admits none of their providers (see
 * `hasInferenceProviderUserByokForModel`).
 */
export async function modelsServedByOrganizationInferenceProviderUserByok(
  organizationId: string,
  modelIds: readonly string[]
): Promise<string[]> {
  if (modelIds.length === 0) return [];
  const providerIds = await getOrganizationByokProviderIds(readDb, organizationId);
  const served = await Promise.all(
    modelIds.map(modelId => hasInferenceProviderUserByokForModel(modelId, providerIds))
  );
  return modelIds.filter((_modelId, index) => served[index]);
}
