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
import { createByokRouteRank } from '@kilocode/web-shared/lib/ai-gateway/byok/route-order';
import { getAllowedGatewayRoutedByokProviders } from '@kilocode/web-shared/lib/ai-gateway/providers/route-plan';
import { isGatewayUserByokProviderId } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { mapModelIdToVercel } from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { getVercelModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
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
export type NonChatVercelModelType = 'embedding' | 'evaluation';

export type NonChatRoute = {
  provider: Provider;
  /** The owner's keys that pay for the route, or null when Kilo pays. */
  userByok: BYOKResult[] | null;
};

/**
 * Whether the Vercel AI Gateway serves the model under the id `mapModelIdToVercel` maps it to.
 * The request names an OpenRouter catalog id: models only Vercel serves are deliberately not
 * supported on these endpoints yet (see `packages/web-shared/AGENTS.md`).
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
 * Kilo's route once the owner's keys did not serve. A key that would have served but could not
 * makes the request a BYOK request, which takes Kilo's route only when the owner allows it.
 */
function kiloRouteUnlessRefused(
  reasons: ByokUnservableReason[],
  kiloCreditsFallback: boolean,
  kiloRoute: () => Promise<NonChatRoute>
): Promise<NonChatRouteResult> | NonChatKiloCreditsFallbackRefused {
  if (reasons.length > 0 && !kiloCreditsFallback) {
    return { kind: 'byok-kilo-credits-fallback-refused', reasons };
  }
  return kiloRoute();
}

/**
 * Picks the route of an embeddings or System One request. In the owner's BYOK route order, the
 * first enabled key that serves the model takes it:
 *
 * - a provider key the Vercel AI Gateway serves the mapped model with; every such key of the owner
 *   then travels with the request, as chat's Vercel BYOK route does,
 * - the owner's OpenRouter key, which serves any model OpenRouter does,
 * - the owner's Vercel AI Gateway key, when Vercel serves the mapped model.
 *
 * Direct BYOK keys never serve these endpoints. Free models are Kilo-funded, so gateway keys never
 * serve them, as on chat.
 * Without a key Kilo pays: through OpenRouter, or through Kilo's Vercel AI Gateway when the
 * organization disabled OpenRouter and Vercel serves the mapped model. Kilo's Vercel opt-out list
 * does not apply to these endpoints; the gateway settings decide afterwards whether the route may
 * serve the request.
 *
 * A key that would serve the model but is disabled or unreadable makes Kilo's route subject to the
 * owner's Kilo-credits fallback setting: off, the request is refused (an unreadable key keeps its
 * own `unreadable` result); on, it continues on Kilo's route. These endpoints have no upstream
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
  const reasons: ByokUnservableReason[] = [];
  /** Null when the key's route serves; otherwise the request goes on to the next key. */
  const unreadable = (key: ByokKeyState): ByokKeysUnreadable | null => {
    reasons.push({
      route: 'byok-key',
      provider_id: key.providerId,
      reason: 'unreadable-credential',
    });
    return kiloCreditsFallback ? null : BYOK_KEYS_UNREADABLE;
  };

  if (!isAnonymousContext(user)) {
    const allowedProviderIds = await getAllowedGatewayRoutedByokProviders(requestedModel, {
      includeGatewayKeys: await isGatewayUserByokEligibleModel(requestedModel),
      getAllowedProviders: async () => input.allowedProviders,
    });
    if (allowedProviderIds.length > 0) {
      const { keys, decrypt } = await loadKeysInRouteOrder(user, organizationId);
      const candidates = keys.filter(key => allowedProviderIds.includes(key.providerId));
      let providerKeysTried = false;
      for (const key of candidates) {
        // Only the OpenRouter key serves without Vercel; every other key needs Vercel's model.
        if (key.providerId !== 'openrouter' && !(await servesOnVercel())) continue;
        if (!key.isEnabled) {
          reasons.push({ route: 'byok-key', provider_id: key.providerId, reason: 'disabled' });
          continue;
        }
        if (key.providerId === 'openrouter' || key.providerId === 'vercel-ai-gateway') {
          const decryption = await decrypt(key);
          if (decryption.kind === 'unreadable') {
            const refusal = unreadable(key);
            if (refusal) return refusal;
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
        // One undecryptable key does not fail the request while another still decrypts. When none
        // does, fail closed so the request never falls back to a route Kilo pays for, unless the
        // owner allows that.
        const results = await Promise.allSettled(providerKeys.map(decrypt));
        const credentials = results.flatMap(result =>
          result.status === 'fulfilled' && result.value.kind === 'decrypted'
            ? [result.value.credential]
            : []
        );
        if (credentials.length > 0) return { provider: VERCEL_AI_GATEWAY, userByok: credentials };
        const [first] = results;
        if (first?.status === 'rejected' && !kiloCreditsFallback) throw first.reason;
        for (const providerKey of providerKeys) {
          reasons.push({
            route: 'byok-key',
            provider_id: providerKey.providerId,
            reason: 'unreadable-credential',
          });
        }
        if (!kiloCreditsFallback) return BYOK_KEYS_UNREADABLE;
      }
    }
  }

  return kiloRouteUnlessRefused(reasons, kiloCreditsFallback, async () =>
    input.openRouterDisabled && (await servesOnVercel())
      ? { provider: VERCEL_AI_GATEWAY, userByok: null }
      : { provider: OPENROUTER, userByok: null }
  );
}

/**
 * Picks the route of a transcription request. Transcriptions run only on OpenRouter: through the
 * owner's enabled OpenRouter key, otherwise on Kilo's account. The organization provider
 * allow-list does not restrict gateway keys, as on chat. A disabled or unreadable OpenRouter key
 * makes Kilo's route subject to the owner's Kilo-credits fallback setting, as for embeddings.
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
  if (!isAnonymousContext(user) && (await isGatewayUserByokEligibleModel(requestedModel))) {
    const { keys, decrypt } = await loadKeysInRouteOrder(user, organizationId);
    const key = keys.find(candidate => candidate.providerId === 'openrouter');
    if (key && !key.isEnabled) {
      reasons.push({ route: 'byok-key', provider_id: key.providerId, reason: 'disabled' });
    } else if (key) {
      const decryption = await decrypt(key);
      if (decryption.kind === 'decrypted') {
        return {
          provider: createUserOpenRouterProvider(decryption.credential.decryptedAPIKey),
          userByok: [decryption.credential],
        };
      }
      if (!kiloCreditsFallback) return decryption;
      reasons.push({
        route: 'byok-key',
        provider_id: key.providerId,
        reason: 'unreadable-credential',
      });
    }
  }
  return kiloRouteUnlessRefused(reasons, kiloCreditsFallback, async () => ({
    provider: OPENROUTER,
    userByok: null,
  }));
}
