import type { MintBinding, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { stsBrokerProof, type StsBrokerEnv } from './secrets';

/** The bindings a `GIT_TOKEN_SERVICE` sender reads to mint its trailing RPC `auth` token. */
export type GitTokenRpcAuthEnv = StsBrokerEnv & { STS?: Partial<MintBinding> };

function canMint(binding: Partial<MintBinding> | undefined): binding is MintBinding {
  return typeof binding?.mintTokens === 'function';
}

/**
 * The `git-token-service:rpc.tokens.read` STS token every `GIT_TOKEN_SERVICE` read takes as its
 * trailing `auth` argument, or `undefined` when this deployment cannot mint (no `STS` mint binding
 * or no broker key, as in unit tests and local development) or the mint fails. The receiver
 * decides whether an absent token is admitted, so a sender never fails here.
 */
export async function gitTokenReadAuth(
  env: GitTokenRpcAuthEnv,
  ctx?: ServiceTokensExecutionContext
): Promise<string | undefined> {
  if (!canMint(env.STS) || !env.STS_BROKER_CALLER_HMAC_KEY) return undefined;
  try {
    const read = await readStsToken(env.STS, STS_GIT_TOKEN_SERVICE_RPC_TOKENS_READ, ctx, {
      brokerProof: stsBrokerProof(env),
    });
    return read.kind === 'token' ? read.token : undefined;
  } catch {
    // A malformed broker key throws from the proof settings; the call goes out without a token.
    return undefined;
  }
}

/** Strictly below git-token-service's 5-minute `EXPIRY_BUFFER_MS`. */
export const GIT_TOKEN_CACHE_TTL_MS = 4 * 60 * 1000;
export const GIT_TOKEN_CACHE_MAX_ENTRIES = 64;

type GitTokenCacheEntry = {
  installationId: string;
  appType: 'standard' | 'lite';
  expectedIntegrationId: string | undefined;
  allowAuthenticationRecovery: boolean;
  promise: Promise<string>;
  expiresAt: number;
};

export type GitTokenServiceWithAuth = DismissTokenService & {
  /** Remove the cached token for one normalized `getToken` tuple. */
  invalidateToken(
    installationId: string,
    appType?: 'standard' | 'lite',
    expectedIntegrationId?: string,
    allowAuthenticationRecovery?: boolean
  ): void;
  /** Remove every cached token in this invocation. */
  clearTokenCache(): void;
};

function gitTokenCacheKey(
  installationId: string,
  appType: 'standard' | 'lite',
  expectedIntegrationId: string | undefined,
  allowAuthenticationRecovery: boolean
): string {
  return JSON.stringify([
    installationId,
    appType,
    expectedIntegrationId ?? null,
    allowAuthenticationRecovery,
  ]);
}

/**
 * `env.GIT_TOKEN_SERVICE` with each read's STS token in its trailing `auth` slot. An unminted call
 * keeps its exact argument list; a minted `getToken` fills the optional slots before `auth` with
 * the receiver's defaults (`'standard'`, no integration pin, no recovery).
 *
 * `getToken` is memoized per invocation in a bounded LRU + TTL map so repository loops on one
 * installation share a single STS read and `GIT_TOKEN_SERVICE.getToken` RPC. The most recent entry
 * has a direct-match fast path that avoids key construction and promise wrapping on cache hits.
 */
export function gitTokenServiceWithAuth(
  env: GitTokenRpcAuthEnv & { GIT_TOKEN_SERVICE: DismissTokenService },
  ctx?: ServiceTokensExecutionContext
): GitTokenServiceWithAuth {
  const service = env.GIT_TOKEN_SERVICE;
  const cache = new Map<string, GitTokenCacheEntry>();
  let recent: GitTokenCacheEntry | undefined;

  const pruneExpired = (now: number): void => {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= now) {
        cache.delete(key);
        if (recent === entry) recent = undefined;
      }
    }
  };

  const storeCached = (key: string, entry: GitTokenCacheEntry, now: number): void => {
    pruneExpired(now);
    cache.delete(key);
    while (cache.size >= GIT_TOKEN_CACHE_MAX_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      if (recent === oldest) recent = undefined;
    }
    cache.set(key, entry);
    recent = entry;
    entry.promise.then(undefined, () => {
      if (cache.get(key) === entry) cache.delete(key);
      if (recent === entry) recent = undefined;
    });
  };

  const fetchToken = async (
    installationId: string,
    appType: 'standard' | 'lite' | undefined,
    expectedIntegrationId: string | undefined,
    allowAuthenticationRecovery: boolean | undefined
  ): Promise<string> => {
    const auth = await gitTokenReadAuth(env, ctx);
    if (auth === undefined) {
      return allowAuthenticationRecovery === undefined
        ? service.getToken(installationId, appType, expectedIntegrationId)
        : service.getToken(
            installationId,
            appType,
            expectedIntegrationId,
            allowAuthenticationRecovery
          );
    }
    return service.getToken(
      installationId,
      appType ?? 'standard',
      expectedIntegrationId,
      allowAuthenticationRecovery ?? false,
      auth
    );
  };

  return {
    getToken(installationId, appType, expectedIntegrationId, allowAuthenticationRecovery) {
      const normalizedAppType = appType ?? 'standard';
      const normalizedRecovery = allowAuthenticationRecovery ?? false;
      const now = Date.now();
      if (
        recent !== undefined &&
        recent.expiresAt > now &&
        recent.installationId === installationId &&
        recent.appType === normalizedAppType &&
        recent.expectedIntegrationId === expectedIntegrationId &&
        recent.allowAuthenticationRecovery === normalizedRecovery
      ) {
        return recent.promise;
      }
      const key = gitTokenCacheKey(
        installationId,
        normalizedAppType,
        expectedIntegrationId,
        normalizedRecovery
      );
      const cached = cache.get(key);
      if (cached !== undefined) {
        if (cached.expiresAt > now) {
          cache.delete(key);
          cache.set(key, cached);
          recent = cached;
          return cached.promise;
        }
        cache.delete(key);
        if (recent === cached) recent = undefined;
      }
      const promise = fetchToken(
        installationId,
        appType,
        expectedIntegrationId,
        allowAuthenticationRecovery
      );
      storeCached(
        key,
        {
          installationId,
          appType: normalizedAppType,
          expectedIntegrationId,
          allowAuthenticationRecovery: normalizedRecovery,
          promise,
          expiresAt: now + GIT_TOKEN_CACHE_TTL_MS,
        },
        now
      );
      return promise;
    },
    invalidateToken(installationId, appType, expectedIntegrationId, allowAuthenticationRecovery) {
      const key = gitTokenCacheKey(
        installationId,
        appType ?? 'standard',
        expectedIntegrationId,
        allowAuthenticationRecovery ?? false
      );
      const entry = cache.get(key);
      cache.delete(key);
      if (recent === entry) recent = undefined;
    },
    clearTokenCache() {
      cache.clear();
      recent = undefined;
    },
    async getRepositoryToken(installationId, appType, expectedIntegrationId, repositoryId) {
      const auth = await gitTokenReadAuth(env, ctx);
      return auth === undefined
        ? service.getRepositoryToken(installationId, appType, expectedIntegrationId, repositoryId)
        : service.getRepositoryToken(
            installationId,
            appType,
            expectedIntegrationId,
            repositoryId,
            auth
          );
    },
  };
}
