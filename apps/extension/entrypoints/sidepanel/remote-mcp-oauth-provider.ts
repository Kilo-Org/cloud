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
  remoteMcpOAuthStorageGeneration,
  updateRemoteMcpOAuthState,
} from '../../src/shared/remote-mcp-storage';
import {
  buildPublicClientMetadata,
  parseAuthorizationRedirect,
} from '../../src/shared/remote-mcp-oauth';

const REDIRECT_PATH = 'remote-mcp';
const OAUTH_STATE_CACHE_TTL_MS = 60_000;

interface CachedOAuthState {
  readonly accountGeneration: number;
  readonly loadedAt: number;
  readonly storageGeneration: number;
  readonly value: RemoteMcpOAuthState | undefined;
}

interface PendingOAuthState {
  readonly accountGeneration: number;
  readonly promise: Promise<RemoteMcpOAuthState | undefined>;
  readonly storageGeneration: number;
  readonly token: object;
}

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
  /** Returns the authorization code captured by the last redirect, or undefined. */
  takeAuthorizationCode(): string | undefined;
}

export const createRemoteMcpOAuthProvider = ({
  server,
  storageArea,
}: {
  readonly server: RemoteMcpServer;
  readonly storageArea: RemoteMcpStorageArea;
}): RemoteMcpOAuthProvider => {
  const redirectUrl = browser.identity.getRedirectURL(REDIRECT_PATH);
  const clientMetadata = buildPublicClientMetadata(redirectUrl);
  let authorizationCode: string | undefined = undefined;
  let cachedState: CachedOAuthState | undefined = undefined;
  let pendingState: PendingOAuthState | undefined = undefined;
  let cacheEpoch = 0;

  const invalidateStateCache = (): void => {
    cacheEpoch += 1;
    cachedState = undefined;
    pendingState = undefined;
  };

  /*
   * The SDK transport reads tokens before every request. Cache one loaded state
   * per provider (bounded by the idle session pool), keyed by storage and
   * account generations so writes and account switches invalidate it at once.
   */
  const readOAuthState = (): Promise<RemoteMcpOAuthState | undefined> => {
    const storageGeneration = remoteMcpOAuthStorageGeneration();
    const accountGeneration = accountScopeGeneration();
    if (
      cachedState !== undefined &&
      cachedState.storageGeneration === storageGeneration &&
      cachedState.accountGeneration === accountGeneration &&
      Date.now() - cachedState.loadedAt < OAUTH_STATE_CACHE_TTL_MS
    ) {
      return Promise.resolve(cachedState.value);
    }
    if (
      pendingState !== undefined &&
      pendingState.storageGeneration === storageGeneration &&
      pendingState.accountGeneration === accountGeneration
    ) {
      return pendingState.promise;
    }

    const epoch = cacheEpoch;
    const token = {};
    const promise = loadRemoteMcpOAuthState(storageArea, server.id).then(
      value => {
        if (pendingState?.token === token) {
          pendingState = undefined;
        }
        if (
          cacheEpoch === epoch &&
          remoteMcpOAuthStorageGeneration() === storageGeneration &&
          accountScopeGeneration() === accountGeneration
        ) {
          cachedState = {
            accountGeneration,
            loadedAt: Date.now(),
            storageGeneration,
            value,
          };
        }
        return value;
      },
      (error: unknown) => {
        if (pendingState?.token === token) {
          pendingState = undefined;
        }
        throw error;
      }
    );
    pendingState = { accountGeneration, promise, storageGeneration, token };
    return promise;
  };

  // Merge a partial OAuth state into this server's persisted oauth blob.
  // Passing no patch clears the server's oauth state entirely.
  const updateOAuthState = async (patch?: Partial<RemoteMcpOAuthState>): Promise<void> => {
    invalidateStateCache();
    await updateRemoteMcpOAuthState(storageArea, server.id, patch);
  };

  return {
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
      invalidateStateCache();
      if (scope === 'all') {
        await updateOAuthState();
        authorizationCode = undefined;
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
      }
    },

    async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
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
      authorizationCode = parseAuthorizationRedirect(redirect);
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
