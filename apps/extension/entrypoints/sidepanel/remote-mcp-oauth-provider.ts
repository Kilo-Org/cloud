/* eslint-disable max-lines */
import { browser } from '#imports';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { accountScopeGeneration } from '../../src/shared/account-scope';
import type { RemoteMcpOAuthState, RemoteMcpServer } from '../../src/shared/remote-mcp';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import {
  loadRemoteMcpOAuthState,
  remoteMcpStoreMutationVersion,
  updateRemoteMcpOAuthState,
} from '../../src/shared/remote-mcp-storage';
import {
  buildPublicClientMetadata,
  generateOAuthState,
  parseAuthorizationRedirect,
  validateClientMetadataUrl,
} from '../../src/shared/remote-mcp-oauth';
import { assertAllowedRemoteMcpRequestUrl } from '../../src/shared/remote-mcp-url';
import { invalidateRemoteMcpHydratedStore } from './remote-mcp-hydration';

const REDIRECT_PATH = 'remote-mcp';

export const OAUTH_STATE_CACHE_MAX_ENTRIES = 64;
export const OAUTH_STATE_CACHE_TTL_MS = 60_000;

interface OAuthStateCacheEntry {
  readonly fetchedAt: number;
  readonly generation: number;
  readonly globalEpoch: number;
  readonly mutationVersion: number;
  readonly serverEpoch: number;
  readonly state: RemoteMcpOAuthState | undefined;
}

interface InFlightOAuthStateRead {
  readonly generation: number;
  readonly globalEpoch: number;
  readonly mutationVersion: number;
  readonly promise: Promise<RemoteMcpOAuthState | undefined>;
  readonly serverEpoch: number;
}

interface InFlightOAuthStateReadRecord {
  entry?: InFlightOAuthStateRead;
}

const MAX_SERVER_CACHE_EPOCHS = 256;

let oauthStateCache = new WeakMap<RemoteMcpStorageArea, Map<string, OAuthStateCacheEntry>>();
let inFlightOAuthStateReads = new WeakMap<
  RemoteMcpStorageArea,
  Map<string, InFlightOAuthStateRead>
>();
let globalCacheEpoch = 0;
let accountScopeCacheGeneration = accountScopeGeneration();
const serverCacheEpochs = new Map<string, number>();

const serverCacheEpoch = (serverId: string): number => serverCacheEpochs.get(serverId) ?? 0;

const clearOAuthStateCache = (): void => {
  oauthStateCache = new WeakMap();
  inFlightOAuthStateReads = new WeakMap();
  serverCacheEpochs.clear();
  globalCacheEpoch += 1;
  accountScopeCacheGeneration = accountScopeGeneration();
};

const syncOAuthStateCacheAccountScope = (): void => {
  if (accountScopeGeneration() !== accountScopeCacheGeneration) {
    clearOAuthStateCache();
  }
};

/**
 * Drops cached OAuth state for one server, or every server when omitted. In-flight
 * reads captured the previous epoch and will not populate the cache when they settle.
 */
export const invalidateRemoteMcpOAuthStateCache = (serverId?: string): void => {
  syncOAuthStateCacheAccountScope();
  if (serverId === undefined || serverCacheEpochs.size >= MAX_SERVER_CACHE_EPOCHS) {
    clearOAuthStateCache();
    return;
  }
  serverCacheEpochs.set(serverId, serverCacheEpoch(serverId) + 1);
};

const cacheKeyFor = (generation: number, serverId: string): string => `${generation}:${serverId}`;

const cacheOAuthState = (
  storageArea: RemoteMcpStorageArea,
  key: string,
  entry: OAuthStateCacheEntry
): void => {
  let cacheMap = oauthStateCache.get(storageArea);
  if (cacheMap === undefined) {
    cacheMap = new Map();
    oauthStateCache.set(storageArea, cacheMap);
  }
  cacheMap.delete(key);
  cacheMap.set(key, entry);
  while (cacheMap.size > OAUTH_STATE_CACHE_MAX_ENTRIES) {
    const oldest = cacheMap.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cacheMap.delete(oldest);
  }
};

/* Shown when the interactive sign-in ends without an authorization code (closed, blocked, or failed). */
export const AUTH_INCOMPLETE_MESSAGE = 'Sign-in did not complete. Start it again with Connect.';

/**
 * SDK `OAuthClientProvider` backed by a single server's persisted OAuth state.
 *
 * The SDK transport drives the flow: on an unauthorized connection it calls
 * `redirectToAuthorization`, which launches the browser auth flow and stashes
 * the returned `code`. The caller then reads it via `takeAuthorizationCode()`
 * and passes it to `transport.finishAuth(code)`.
 */
export interface RemoteMcpOAuthProvider extends OAuthClientProvider {
  state(): string;
  /** Returns the authorization code captured by the last redirect, or undefined. */
  takeAuthorizationCode(): string | undefined;
}

export const createRemoteMcpOAuthProvider = ({
  server,
  storageArea,
  clientMetadataUrl,
}: {
  readonly server: RemoteMcpServer;
  readonly storageArea: RemoteMcpStorageArea;
  readonly clientMetadataUrl?: string;
}): RemoteMcpOAuthProvider => {
  const redirectUrl = browser.identity.getRedirectURL(REDIRECT_PATH);
  const clientMetadata = buildPublicClientMetadata(redirectUrl);
  const validatedClientMetadataUrl =
    clientMetadataUrl === undefined ? undefined : validateClientMetadataUrl(clientMetadataUrl);
  let authorizationCode: string | undefined = undefined;
  let pendingState: string | undefined = undefined;

  const readOAuthState = (): Promise<RemoteMcpOAuthState | undefined> => {
    syncOAuthStateCacheAccountScope();
    const generation = accountScopeGeneration();
    const globalEpoch = globalCacheEpoch;
    const serverEpoch = serverCacheEpoch(server.id);
    const mutationVersion = remoteMcpStoreMutationVersion();
    const key = cacheKeyFor(generation, server.id);
    const now = Date.now();
    const cache = oauthStateCache.get(storageArea);
    const cached = cache?.get(key);
    if (
      cached !== undefined &&
      cached.generation === generation &&
      cached.globalEpoch === globalEpoch &&
      cached.serverEpoch === serverEpoch &&
      cached.mutationVersion === mutationVersion &&
      now >= cached.fetchedAt &&
      now - cached.fetchedAt < OAUTH_STATE_CACHE_TTL_MS
    ) {
      // Refresh LRU position.
      cache?.delete(key);
      cache?.set(key, cached);
      return Promise.resolve(cached.state);
    }
    if (cached !== undefined) {
      // Drop expired or stale entries on access so they neither linger nor consume LRU capacity.
      cache?.delete(key);
    }

    let inFlight = inFlightOAuthStateReads.get(storageArea);
    const pending = inFlight?.get(key);
    if (
      pending !== undefined &&
      pending.generation === generation &&
      pending.globalEpoch === globalEpoch &&
      pending.serverEpoch === serverEpoch &&
      pending.mutationVersion === mutationVersion
    ) {
      return pending.promise;
    }
    if (inFlight === undefined) {
      inFlight = new Map();
      inFlightOAuthStateReads.set(storageArea, inFlight);
    }
    const inFlightMap = inFlight;
    const inFlightRecord: InFlightOAuthStateReadRecord = {};
    const clearInFlight = (): void => {
      if (inFlightRecord.entry !== undefined && inFlightMap.get(key) === inFlightRecord.entry) {
        inFlightMap.delete(key);
      }
    };
    const tracked: Promise<RemoteMcpOAuthState | undefined> = (async () => {
      try {
        const state = await loadRemoteMcpOAuthState(storageArea, server.id);
        if (
          accountScopeGeneration() === generation &&
          globalCacheEpoch === globalEpoch &&
          serverCacheEpoch(server.id) === serverEpoch &&
          remoteMcpStoreMutationVersion() === mutationVersion
        ) {
          cacheOAuthState(storageArea, key, {
            fetchedAt: Date.now(),
            generation,
            globalEpoch,
            mutationVersion,
            serverEpoch,
            state,
          });
        }
        return state;
      } finally {
        clearInFlight();
      }
    })();
    inFlightRecord.entry = {
      generation,
      globalEpoch,
      mutationVersion,
      promise: tracked,
      serverEpoch,
    };
    inFlightMap.set(key, inFlightRecord.entry);
    return tracked;
  };

  // Merge a partial OAuth state into this server's persisted oauth blob.
  // Passing no patch clears the server's oauth state entirely.
  const updateOAuthState = async (patch?: Partial<RemoteMcpOAuthState>): Promise<void> => {
    syncOAuthStateCacheAccountScope();
    const generation = accountScopeGeneration();
    const globalEpoch = globalCacheEpoch;
    const serverEpoch = serverCacheEpoch(server.id);
    const mutationVersion = remoteMcpStoreMutationVersion();
    const outcome = await updateRemoteMcpOAuthState(storageArea, server.id, patch);
    if (outcome.status === 'applied') {
      invalidateRemoteMcpHydratedStore();
    }
    const currentMutationVersion = remoteMcpStoreMutationVersion();
    if (
      outcome.status === 'applied' &&
      accountScopeGeneration() === generation &&
      globalCacheEpoch === globalEpoch &&
      serverCacheEpoch(server.id) === serverEpoch &&
      currentMutationVersion === mutationVersion + 1
    ) {
      cacheOAuthState(storageArea, cacheKeyFor(generation, server.id), {
        fetchedAt: Date.now(),
        generation,
        globalEpoch,
        mutationVersion: currentMutationVersion,
        serverEpoch,
        state: outcome.result,
      });
    }
  };

  return {
    ...(validatedClientMetadataUrl === undefined
      ? {}
      : { clientMetadataUrl: validatedClientMetadataUrl }),
    async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
      const state = await readOAuthState();
      return state?.clientInformation;
    },

    get clientMetadata(): OAuthClientMetadata {
      return clientMetadata;
    },

    async codeVerifier(): Promise<string> {
      const state = await readOAuthState();
      if (state?.codeVerifier === undefined) {
        throw new Error('No OAuth code verifier is saved for this server.');
      }
      return state.codeVerifier;
    },

    async invalidateCredentials(
      scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'
    ): Promise<void> {
      if (scope === 'all') {
        await updateOAuthState();
        authorizationCode = undefined;
        pendingState = undefined;
        return;
      }
      if (scope === 'client') {
        await updateOAuthState({ clientInformation: undefined });
      }
      if (scope === 'tokens') {
        await updateOAuthState({ tokens: undefined });
      }
      if (scope === 'verifier') {
        await updateOAuthState({ codeVerifier: undefined });
        authorizationCode = undefined;
        pendingState = undefined;
      }
    },

    async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
      assertAllowedRemoteMcpRequestUrl(authorizationUrl, new URL(server.url), {
        allowCrossOrigin: true,
      });
      const expectedState = pendingState ?? generateOAuthState();
      pendingState = undefined;
      authorizationCode = undefined;
      authorizationUrl.searchParams.set('state', expectedState);
      let redirect: string | undefined = undefined;
      try {
        redirect = await browser.identity.launchWebAuthFlow({
          interactive: true,
          url: authorizationUrl.toString(),
        });
      } catch (error) {
        // Closing or blocking the browser flow rejects; the user needs the outcome, not the platform error.
        throw new Error(AUTH_INCOMPLETE_MESSAGE, { cause: error });
      }
      if (redirect === undefined) {
        throw new Error(AUTH_INCOMPLETE_MESSAGE);
      }
      authorizationCode = parseAuthorizationRedirect(redirect, expectedState);
    },

    get redirectUrl(): string {
      return redirectUrl;
    },

    async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
      await updateOAuthState({ clientInformation });
    },

    async saveCodeVerifier(codeVerifier: string): Promise<void> {
      await updateOAuthState({ codeVerifier });
    },

    async saveTokens(tokens: OAuthTokens): Promise<void> {
      await updateOAuthState({ tokens });
    },

    state(): string {
      pendingState = generateOAuthState();
      return pendingState;
    },

    takeAuthorizationCode(): string | undefined {
      const code = authorizationCode;
      authorizationCode = undefined;
      return code;
    },

    async tokens(): Promise<OAuthTokens | undefined> {
      const state = await readOAuthState();
      return state?.tokens;
    },
  };
};
