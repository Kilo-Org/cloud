import type { User } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { isAnonymousContext, type AnonymousUserContext } from '@kilocode/web-shared/lib/anonymous';
import {
  BYOK_KEYS_UNREADABLE,
  byokOwner,
  getStoredByokKeys,
  isGatewayUserByokEligibleModel,
  type ByokDecryption,
  type ByokKeyState,
  type ByokKeysUnreadable,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import { logByokCredentialFailure } from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';
import { createByokRouteRank } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import { getAllowedGatewayRoutedByokProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';
import { isGatewayUserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getVercelModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getOpenRouterEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { getVercelOnlyNonChatModels } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/vercel-only-models';
import type { VercelOnlyNonChatModelType } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/find-vercel-only-models';
import {
  createUserOpenRouterProvider,
  OPENROUTER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import {
  createUserVercelAiGatewayProvider,
  VERCEL_AI_GATEWAY,
} from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import type { BYOKResult, Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { ByokUnservableReason } from '@kilocode/web-shared/lib/ai-gateway/providers/routing-decision';

/**
 * The Vercel model `type` of a non-chat endpoint's models: `embedding` for embeddings and
 * `evaluation` for System One decisions.
 */
export type NonChatVercelModelType = VercelOnlyNonChatModelType;

export type NonChatRoute = {
  provider: Provider;
  /** The owner's keys that pay for the route, or null when Kilo pays. */
  userByok: BYOKResult[] | null;
};

/**
 * Whether the Vercel AI Gateway serves the model under the id `mapModelIdToVercel` maps it to.
 */
export async function isVercelNonChatModel(
  requestedModel: string,
  modelType: NonChatVercelModelType
): Promise<boolean> {
  const [vercelModels, vercelModelId] = await Promise.all([
    getVercelModelsMetadataFromDatabase(),
    mapModelIdToVercel(requestedModel),
  ]);
  return vercelModels[vercelModelId]?.type === modelType;
}

async function isVercelOnlyNonChatModel(
  requestedModel: string,
  modelType: NonChatVercelModelType
): Promise<boolean> {
  if (!(await getVercelOnlyNonChatModels(modelType)).has(requestedModel)) return false;
  if (modelType !== 'embedding') return true;
  // A model whose OpenRouter endpoints are not stored is missing from the gateway catalog, but
  // OpenRouter's embedding inventory still lists it. An owner's OpenRouter key must then serve it,
  // also while that inventory is unavailable.
  const openRouterCatalog = await getOpenRouterEmbeddingModelCatalogFromDatabase();
  return (
    openRouterCatalog !== null &&
    !openRouterCatalog.models.some(model => model.id === requestedModel)
  );
}

async function loadKeysInRouteOrder(
  user: User,
  organizationId: string | undefined
): Promise<{ keys: ByokKeyState[]; decrypt: (key: ByokKeyState) => Promise<ByokDecryption> }> {
  const stored = await getStoredByokKeys(readDb, byokOwner(user.id, organizationId));
  const rank = createByokRouteRank(stored.keys);
  return {
    keys: stored.keys.toSorted((a, b) => rank(a.providerId) - rank(b.providerId)),
    decrypt: key => stored.decrypt(key.providerId),
  };
}

/**
 * A key of the owner that would serve the request could not, and the owner's setting does not
 * allow falling back to Kilo credits (see `kilo-credits-fallback.ts`).
 */
export type NonChatKiloCreditsFallbackRefused = {
  kind: 'byok-kilo-credits-fallback-refused';
  reasons: ByokUnservableReason[];
};

export type NonChatRouteResult =
  | NonChatRoute
  | ByokKeysUnreadable
  | NonChatKiloCreditsFallbackRefused;

/**
 * Why Kilo's route may not take a request the owner's keys did not serve, or null when it may. A
 * key that would have served but could not makes it a BYOK request, which takes Kilo's route only
 * when the owner allows it. Off, keys that were all unreadable keep their own `unreadable` result,
 * and keys whose decryption all threw rethrow the first error.
 */
function byokRefusal(
  reasons: ByokUnservableReason[],
  firstError: { error: unknown } | undefined,
  kiloCreditsFallback: boolean
): ByokKeysUnreadable | NonChatKiloCreditsFallbackRefused | null {
  if (reasons.length === 0 || kiloCreditsFallback) return null;
  logByokCredentialFailure(reasons);
  if (firstError && reasons.every(reason => reason.reason === 'unusable-credential')) {
    throw firstError.error;
  }
  if (reasons.every(reason => reason.reason === 'unreadable-credential')) {
    return BYOK_KEYS_UNREADABLE;
  }
  return { kind: 'byok-kilo-credits-fallback-refused', reasons };
}

/**
 * Picks the route of an embeddings or System One request. In the owner's BYOK route order, the
 * first enabled key that serves the model takes it:
 *
 * - a provider key the Vercel AI Gateway serves the mapped model with; every such key of the owner
 *   that can be decrypted then travels with the request,
 * - the owner's OpenRouter key, which serves any model OpenRouter does (never one that only Vercel
 *   serves),
 * - the owner's Vercel AI Gateway key, when Vercel serves the mapped model.
 *
 * Direct BYOK keys never serve these endpoints. As on chat, gateway keys skip free models.
 * Without a key, Kilo routes through OpenRouter, or through its Vercel AI Gateway when only Vercel
 * serves the model, or when the organization disabled OpenRouter and Vercel serves the mapped model. Kilo's Vercel opt-out list
 * does not apply to these endpoints; the gateway settings decide afterwards whether the route may
 * serve the request.
 *
 * An enabled key that would serve the model but cannot be decrypted yields to the owner's next key.
 * When none serves, Kilo's route is subject to the owner's Kilo-credits fallback setting: off, the
 * request is refused (keys that were all unreadable keep their own `unreadable` result); on, it
 * continues on Kilo's route. A disabled key does not count. These endpoints have no upstream
 * failover, so an upstream failure of a key is returned as is.
 */
export async function resolveEmbeddingOrDecisionRoute(input: {
  requestedModel: string;
  modelType: NonChatVercelModelType;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  /** The OpenRouter provider slugs the organization policy allows, or undefined for any. */
  allowedProviders: ReadonlySet<string> | undefined;
  openRouterDisabled: boolean;
  /** The owner's `resolveByokKiloCreditsFallback` setting. */
  kiloCreditsFallback: boolean;
}): Promise<NonChatRouteResult> {
  const { requestedModel, modelType, user, organizationId, kiloCreditsFallback } = input;
  let vercelServesModel: Promise<boolean> | undefined;
  const servesOnVercel = () =>
    (vercelServesModel ??= isVercelNonChatModel(requestedModel, modelType));
  const isVercelOnly = await isVercelOnlyNonChatModel(requestedModel, modelType);
  const reasons: ByokUnservableReason[] = [];
  let firstError: { error: unknown } | undefined;

  if (!isAnonymousContext(user)) {
    const allowedProviderIds = await getAllowedGatewayRoutedByokProviders(requestedModel, {
      includeGatewayKeys: await isGatewayUserByokEligibleModel(requestedModel),
      getAllowedProviders: async () => input.allowedProviders,
    });
    if (allowedProviderIds.length > 0) {
      const { keys, decrypt } = await loadKeysInRouteOrder(user, organizationId);
      const candidates = keys.filter(key => allowedProviderIds.includes(key.providerId));
      let providerKeysTried = false;
      // A key that cannot serve yields to the owner's next key, whatever the fallback setting.
      for (const key of candidates) {
        // Only the OpenRouter key serves without Vercel; every other key needs Vercel's model.
        if (key.providerId === 'openrouter' ? isVercelOnly : !(await servesOnVercel())) continue;
        // A key the owner turned off does not count as configured.
        if (!key.isEnabled) continue;
        if (key.providerId === 'openrouter' || key.providerId === 'vercel-ai-gateway') {
          let decryption: ByokDecryption;
          try {
            decryption = await decrypt(key);
          } catch (error) {
            firstError ??= { error };
            reasons.push({
              route: 'byok-key',
              provider_id: key.providerId,
              reason: 'unusable-credential',
            });
            continue;
          }
          if (decryption.kind === 'unreadable') {
            reasons.push({
              route: 'byok-key',
              provider_id: key.providerId,
              reason: 'unreadable-credential',
            });
            continue;
          }
          return {
            provider:
              key.providerId === 'openrouter'
                ? createUserOpenRouterProvider(decryption.credential.decryptedAPIKey)
                : createUserVercelAiGatewayProvider(decryption.credential.decryptedAPIKey),
            userByok: [decryption.credential],
          };
        }
        if (providerKeysTried) continue;
        providerKeysTried = true;
        const providerKeys = candidates.filter(
          candidate => candidate.isEnabled && !isGatewayUserByokProviderId(candidate.providerId)
        );
        // One undecryptable key does not fail the request while another still decrypts.
        const results = await Promise.allSettled(providerKeys.map(decrypt));
        const credentials = results.flatMap(result =>
          result.status === 'fulfilled' && result.value.kind === 'decrypted'
            ? [result.value.credential]
            : []
        );
        if (credentials.length > 0) return { provider: VERCEL_AI_GATEWAY, userByok: credentials };
        for (const [index, result] of results.entries()) {
          if (result.status === 'rejected') firstError ??= { error: result.reason };
          reasons.push({
            route: 'byok-key',
            provider_id: providerKeys[index].providerId,
            reason: result.status === 'rejected' ? 'unusable-credential' : 'unreadable-credential',
          });
        }
      }
    }
  }

  const refusal = byokRefusal(reasons, firstError, kiloCreditsFallback);
  if (refusal) return refusal;
  return isVercelOnly || (input.openRouterDisabled && (await servesOnVercel()))
    ? { provider: VERCEL_AI_GATEWAY, userByok: null }
    : { provider: OPENROUTER, userByok: null };
}

/**
 * Picks the route of a transcription request. Transcriptions run only on OpenRouter: through the
 * owner's enabled OpenRouter key, otherwise on Kilo's account. The organization provider
 * allow-list does not restrict gateway keys, as on chat. An enabled OpenRouter key that cannot be
 * decrypted makes Kilo's route subject to the owner's Kilo-credits fallback setting, as for
 * embeddings; a disabled one does not count.
 */
export async function resolveTranscriptionRoute(input: {
  requestedModel: string;
  user: User | AnonymousUserContext;
  organizationId: string | undefined;
  /** The owner's `resolveByokKiloCreditsFallback` setting. */
  kiloCreditsFallback: boolean;
}): Promise<NonChatRouteResult> {
  const { requestedModel, user, organizationId, kiloCreditsFallback } = input;
  const reasons: ByokUnservableReason[] = [];
  let firstError: { error: unknown } | undefined;
  if (!isAnonymousContext(user) && (await isGatewayUserByokEligibleModel(requestedModel))) {
    const { keys, decrypt } = await loadKeysInRouteOrder(user, organizationId);
    const key = keys.find(candidate => candidate.providerId === 'openrouter');
    // A key the owner turned off does not count as configured.
    if (key?.isEnabled) {
      let decryption: ByokDecryption;
      try {
        decryption = await decrypt(key);
      } catch (error) {
        firstError = { error };
        decryption = BYOK_KEYS_UNREADABLE;
      }
      if (decryption.kind === 'decrypted') {
        return {
          provider: createUserOpenRouterProvider(decryption.credential.decryptedAPIKey),
          userByok: [decryption.credential],
        };
      }
      reasons.push({
        route: 'byok-key',
        provider_id: key.providerId,
        reason: firstError ? 'unusable-credential' : 'unreadable-credential',
      });
    }
  }
  return (
    byokRefusal(reasons, firstError, kiloCreditsFallback) ?? {
      provider: OPENROUTER,
      userByok: null,
    }
  );
}
