import { Effect, Layer } from 'effect';
import {
  CatalogError,
  EntropySource,
  layerAssembler,
  layerBackoff,
  layerKiloGateway,
  ModelCatalog,
  ModelClient,
  type ModelFacts,
  RetryPolicy,
  TokenError,
  TokenSource,
  type TokenSourceService,
  ToolRegistry,
} from '@kilocode/harness-sdk';
import { layerExpoStore } from '@kilocode/harness-sdk/plugins/store/expo';
import * as Crypto from 'expo-crypto';
import { type SQLiteDatabase } from 'expo-sqlite';

import { KILO_GATEWAY_AUDIENCE, resourceOriginOf } from '@kilocode/uts-contracts';
import { getAuthTokenForRequest, usesManagedMobileCredential } from '@/lib/auth/token-owner';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { MOBILE_USES_UTS } from '@/lib/auth/token-issuer';
import { GATEWAY_SCOPE, mobileUtsConfig } from '@/lib/auth/uts-config';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { API_BASE_URL } from '@/lib/config';
import { chatFetch, managedChatFetch, remoteChatFetch } from './fetch';
import { backendHeaders } from './backend-request';
import { rememberKiloImageModels } from './backend-capabilities';
import { listChatBackends } from './backend-store';
import { routedModelClient, targetModelFacts } from './backend-routing';
import { assertBackendTransport } from './backend-transport';
import { chatToolsWithMcp } from './tools';

/**
 * The plugins the chat runs on.
 *
 * `layerKilo` is the wiring most callers want and it builds its own catalog
 * from a fixed table. This app's table is not fixed: the models come from the
 * gateway while the app is running, and a session opened before they arrived
 * would never learn its own context window and so would never compact. So the
 * layers are composed by hand, over a catalog that reads what the app knows now.
 */

/**
 * The one gateway shape every provider it relays speaks.
 *
 * The gateway resolves a model's shapes from the serving provider and does not
 * publish them, and they are not all three. A model served over
 * `chat_completions` alone — the local deterministic model is one — is refused
 * with "This model does not support the messages API" if the session sends any
 * other shape, which read on screen as a question that failed to deliver. So a
 * model nothing has told us about is asked over `chat_completions`: it is the
 * one shape every provider the gateway relays accepts, and the one that keeps
 * a chat working on the models that speak nothing else. The catalog the app
 * reads carries no per-model shapes, so this is the answer for every model
 * until one publishes them.
 */
const RELAYED_SHAPE: ModelFacts = { apiKinds: ['chat_completions'] };

/** What the app has been told about each model, replaced as the catalog loads. */
let known: ReadonlyMap<string, ModelFacts> = new Map();

/**
 * The facts for one gateway model: the shape above, and the window it names.
 *
 * Only the window comes from the list. The shapes do not: the gateway relays a
 * model from whichever provider serves it and says nothing about which shapes
 * that provider speaks, so the assumption above stands for every model.
 */
export function modelFactsFor(model: {
  readonly id: string;
  readonly context_length?: number | null;
}): ModelFacts {
  return model.context_length === null || model.context_length === undefined
    ? RELAYED_SHAPE
    : { ...RELAYED_SHAPE, contextWindow: model.context_length };
}

/** Takes the gateway's model list as the facts a session needs, and which models read images. */
export function rememberModelFacts(
  models: readonly {
    readonly id: string;
    readonly context_length?: number | null;
    readonly supportsImages?: boolean;
  }[]
): void {
  known = new Map(models.map(model => [model.id, modelFactsFor(model)]));
  rememberKiloImageModels(models);
}

/**
 * Randomness, which React Native has no global `crypto` for.
 *
 * The SDK's default reads `crypto.getRandomValues` and says so: a runtime
 * without one supplies its own. This app already ships expo-crypto — it is
 * what encrypts the database — so the identifiers come from the same source
 * as the key.
 */
const layerEntropy = Layer.succeed(EntropySource, {
  bytes: (count: number) => Crypto.getRandomBytes(count),
});

/** One catalog instance, shared by the session and the gateway as it must be. */
const layerCatalog = Layer.succeed(ModelCatalog, {
  facts: (model: string) =>
    Effect.try({
      try: () => targetModelFacts(model, listChatBackends(), known.get(model) ?? RELAYED_SHAPE),
      catch: cause => new CatalogError({ model, cause }),
    }),
});

/**
 * The signed-in credential, read for every call.
 *
 * The app's token expires and is refreshed under this, and a chat outlives
 * both. Reading it per call is why: a source that held a string would start
 * failing with 401 while still believing in it.
 */
const layerToken = Layer.succeed(TokenSource, {
  get: () =>
    Effect.tryPromise({
      try: async () => {
        const token = await getAuthTokenForRequest();
        if (token === null) {
          throw new Error('the app is signed out');
        }
        return token;
      },
      catch: cause => new TokenError({ cause }),
    }),
} satisfies TokenSourceService);

/**
 * The tools a session may name, for the organization whose credit pays.
 *
 * The set is not frozen: the settings group switch, the Kilo MCP server and the
 * person's remote servers all move while the app runs, and a session opened
 * after a change must be able to name what is on now. So the registry is a live
 * view over the tools rather than a copy taken when the layer was built —
 * `resolveTools` reads it at open, and a tool found later reaches the next
 * session without the runtime being rebuilt.
 *
 * The organization is part of the set: the settings tools read and write the
 * model defaults of the context the chat is in, so a layer built for one
 * organization must not answer with another's.
 */
export function layerToolsFor(organizationId?: string) {
  return Layer.succeed(ToolRegistry, {
    get tools() {
      return chatToolsWithMcp(organizationId);
    },
  });
}

/** Whose credit pays for the chat. */
export type ChatOrg =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly id: string };

/** The organization a chat's settings defaults belong to, when it has one. */
export function organizationIdOf(org: ChatOrg): string | undefined {
  return org.kind === 'organization' ? org.id : undefined;
}

export function layerChatGateway(org: ChatOrg) {
  const legacy = layerKiloGateway({ baseUrl: API_BASE_URL, org, fetch: chatFetch }).pipe(
    Layer.provide(Layer.mergeAll(layerCatalog, layerToken, layerBackoff(2)))
  );
  if (!MOBILE_USES_UTS) {
    return legacy;
  }
  let admission: { epoch: number; origin: string; authorization: string } | undefined = undefined;
  const scopedToken = Layer.succeed(TokenSource, {
    get: () =>
      Effect.tryPromise({
        try: async () => {
          if (!usesManagedMobileCredential() || org.kind !== 'personal') {
            throw new MobileUtsError('resource_not_available');
          }
          const epoch = currentAuthEpoch();
          const origin = resourceOriginOf(mobileUtsConfig().environment, KILO_GATEWAY_AUDIENCE);
          if (origin === null) {
            throw new MobileUtsError('resource_not_available');
          }
          // Only scoped inference loads the native managed credential store.
          const { mobileAccessToken } = await import('@/lib/auth/uts-session');
          const token = await mobileAccessToken(GATEWAY_SCOPE, origin, epoch);
          if (!isCurrentAuthEpoch(epoch) || !usesManagedMobileCredential()) {
            throw new MobileUtsError('superseded');
          }
          admission = { epoch, origin, authorization: `Bearer ${token}` };
          return token;
        },
        catch: cause => new TokenError({ cause }),
      }),
  });
  const managed = layerKiloGateway({
    org,
    baseUrl: API_BASE_URL,
    fetch: async (url, request) => {
      const selected = admission;
      if (
        !selected ||
        !isCurrentAuthEpoch(selected.epoch) ||
        !usesManagedMobileCredential() ||
        request.headers.authorization !== selected.authorization ||
        new URL(url).pathname !== '/api/gateway/v1/chat/completions'
      ) {
        throw new MobileUtsError('superseded');
      }
      const response = await managedChatFetch(
        `${selected.origin}/api/v1/chat/completions`,
        request
      );
      return response;
    },
  }).pipe(Layer.provide(Layer.mergeAll(layerCatalog, scopedToken, layerBackoff(2))));

  return Layer.effect(
    ModelClient,
    Effect.gen(function* selectGateway() {
      const gateway = Effect.gen(function* gatewayClient() {
        return yield* ModelClient;
      });
      const incumbent = yield* Effect.provide(gateway, legacy);
      const hosted = yield* Effect.provide(gateway, managed);
      return {
        stream: request => (usesManagedMobileCredential() ? hosted : incumbent).stream(request),
      };
    })
  );
}

export function chatLayers(database: SQLiteDatabase, org: ChatOrg) {
  const gateway = layerChatGateway(org);
  const routed = Layer.effect(
    ModelClient,
    Effect.gen(function* routed() {
      return routedModelClient({
        kilo: yield* ModelClient,
        retry: yield* RetryPolicy,
        profiles: listChatBackends,
        fetch: remoteChatFetch,
        headers: backendHeaders,
        validateTransport: assertBackendTransport,
      });
    })
  ).pipe(Layer.provide(Layer.merge(gateway, layerBackoff(2))));
  return Layer.mergeAll(
    layerAssembler,
    layerEntropy,
    layerCatalog,
    layerToolsFor(organizationIdOf(org)),
    routed,
    layerExpoStore(database)
  );
}
