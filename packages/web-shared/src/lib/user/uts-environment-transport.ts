import 'server-only';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_FEED_AUDIENCE,
  UTS_FEED_READ_SCOPE,
  httpsFeedSources,
  utsScopeEntry,
  type FeedFetch,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import {
  httpJwksSource,
  type FetchLike,
  type JwksSource,
  type RevocationFeedSource,
  type UtsBootstrapSource,
  type UtsScopeRegistry,
  type WaitUntil,
} from '@kilocode/verify';
import { STS_URL } from '@kilocode/web-shared/lib/config.server';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { isLoopbackStsUrl } from '@kilocode/web-shared/lib/sts-deployment';
import { isConfirmedVercelProductionDeployment } from '@kilocode/web-shared/lib/vercel-deployment';

/**
 * The UTS ports of this deployment's environment, shared by every web verifier of UTS tokens.
 * Every port is the phase 3 transport that serves it; `@kilocode/verify` verifies every key set,
 * head and list itself. Each verifier adds its own audience, resource and route policy.
 */
export type UtsEnvironmentTransport = {
  /** Exact `iss` of this environment's UTS. */
  issuer: string;
  /** This deployment's environment: the one `env` claim a token may carry. */
  environment: UtsEnvironment;
  jwks: JwksSource;
  revocation: RevocationFeedSource;
  bootstrap: UtsBootstrapSource;
  scopeRegistry: UtsScopeRegistry;
  /**
   * Starts the workload-token read in the background so a cold feed fetch can join its mint.
   * The verifier ignores this outcome; the feed fetch must obtain its own token.
   */
  prewarmFeedToken: (waitUntil: WaitUntil) => void;
};

export type UtsEnvironmentTransportConfig =
  | { status: 'configured'; transport: UtsEnvironmentTransport }
  | { status: 'unconfigured'; reason: string };

const FEED_READ_TOKEN = { audience: UTS_FEED_AUDIENCE, scope: UTS_FEED_READ_SCOPE } as const;

/** A preview cannot opt into another environment's issuer or feed. */
export function utsDeploymentEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  const { VERCEL: vercel, VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = env;
  if (isConfirmedVercelProductionDeployment(env)) return 'production';
  if (
    vercel === undefined &&
    env.NODE_ENV === 'development' &&
    (environment === undefined || environment === 'development') &&
    (target === undefined || target === 'development')
  ) {
    return 'development';
  }
  return null;
}

/** The owner registry seen through the verifier's audience-specific port. */
const scopeRegistry: UtsScopeRegistry = (audience, scope) => {
  const entry = utsScopeEntry(scope);
  return entry !== null && entry.audience === audience
    ? { requiresSession: entry.requiresSession, patEligible: entry.patEligible }
    : null;
};

type ReadToken = () => Promise<string>;

/** Bound both the workload token read and the HTTP read by the verifier's deadline. */
export function workloadFeedFetch(readToken: ReadToken): FeedFetch {
  return async (url, { signal, headers }) => {
    signal.throwIfAborted();
    const aborted = Promise.withResolvers<never>();
    const onAbort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    let token: string;
    const reading = readToken();
    // An abort leaves the read unfinished, so its rejection must stay handled.
    void reading.catch(() => undefined);
    try {
      token = await Promise.race([reading, aborted.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    signal.throwIfAborted();
    return fetch(url, {
      signal,
      headers: { ...headers, authorization: `Bearer ${token}` },
      redirect: 'manual',
      cache: 'no-store',
    });
  };
}

/** Warm through the existing client's single flight; the verifier still decides admission. */
function feedTokenPrewarm(readToken: ReadToken): (waitUntil: WaitUntil) => void {
  let warming = false;
  return waitUntil => {
    if (warming) return;
    warming = true;
    const read = readToken()
      .catch(() => undefined)
      .finally(() => {
        warming = false;
      });
    waitUntil(read);
  };
}

const keySetFetch: FetchLike = (url, init) => fetch(url, { ...init, redirect: 'manual' });

export const UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS = 30 * 60_000;
export const UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES = 16;

type ConfiguredTransport = Extract<UtsEnvironmentTransportConfig, { status: 'configured' }>;

type TransportCacheEntry = {
  config: ConfiguredTransport;
  expiresAt: number;
  lastAccess: number;
};

const TRANSPORT_CACHE_KEY = Symbol.for('kilocode.utsEnvironmentTransportCache');

function transportCacheEntries(): Map<string, TransportCacheEntry> {
  const globals = globalThis as unknown as Record<
    symbol,
    Map<string, TransportCacheEntry> | undefined
  >;
  let entries = globals[TRANSPORT_CACHE_KEY];
  if (entries === undefined) {
    entries = new Map();
    globals[TRANSPORT_CACHE_KEY] = entries;
  }
  return entries;
}

/** Clears every cached transport, so the next lookup builds fresh sources. */
export function invalidateUtsEnvironmentTransportCache(): void {
  transportCacheEntries().clear();
}

export function utsEnvironmentTransportFor(
  environment: UtsEnvironment | null,
  stsUrl: string
): UtsEnvironmentTransportConfig {
  if (environment === null) {
    return { status: 'unconfigured', reason: 'no UTS environment for this deploy target' };
  }
  // A local development run names the loopback issuer its own `sts-local` serves, so the local Web
  // and the local feed share one issuer. Production pins its own issuer. All environments require
  // an authenticated feed; only the public key set is readable without a workload token.
  const stsIssuer = STS_ISSUERS[environment];
  const resolvedStsUrl = environment === 'development' && stsUrl === '' ? stsIssuer : stsUrl;
  const local = environment === 'development' && isLoopbackStsUrl(resolvedStsUrl);
  if (!local && resolvedStsUrl !== stsIssuer) {
    return { status: 'unconfigured', reason: `STS_URL is not the ${environment} STS issuer` };
  }
  const entries = transportCacheEntries();
  const cacheKey = `${environment}\0${resolvedStsUrl}`;
  const now = Date.now();
  const cached = entries.get(cacheKey);
  if (cached !== undefined && now < cached.expiresAt) {
    cached.lastAccess = now;
    // Sliding expiry: active entries keep their source identity, so long-lived verifiers never
    // lose the trust caches keyed by those sources. Only idle entries expire.
    cached.expiresAt = now + UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS;
    return cached.config;
  }
  if (cached !== undefined) entries.delete(cacheKey);

  const endpoints = UTS_ENDPOINTS[environment];
  const readToken = async () =>
    local
      ? stsServiceTokenFrom(resolvedStsUrl, FEED_READ_TOKEN)
      : stsServiceToken(environment, FEED_READ_TOKEN);
  const feed = httpsFeedSources(endpoints.feedOrigin, workloadFeedFetch(readToken));
  const config: ConfiguredTransport = {
    status: 'configured',
    transport: {
      issuer: endpoints.issuer,
      environment,
      jwks: httpJwksSource(endpoints.feedOrigin, keySetFetch),
      revocation: feed.feed,
      bootstrap: feed.bootstrap,
      scopeRegistry,
      prewarmFeedToken: feedTokenPrewarm(readToken),
    },
  };

  for (const [key, entry] of entries) {
    if (now >= entry.expiresAt) entries.delete(key);
  }
  while (entries.size >= UTS_ENVIRONMENT_TRANSPORT_CACHE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestAccess = Number.POSITIVE_INFINITY;
    for (const [key, entry] of entries) {
      if (entry.lastAccess < oldestAccess) {
        oldestKey = key;
        oldestAccess = entry.lastAccess;
      }
    }
    if (oldestKey === undefined) break;
    entries.delete(oldestKey);
  }
  entries.set(cacheKey, {
    config,
    expiresAt: now + UTS_ENVIRONMENT_TRANSPORT_CACHE_TTL_MS,
    lastAccess: now,
  });
  return config;
}

export function utsEnvironmentTransport(): UtsEnvironmentTransportConfig {
  return utsEnvironmentTransportFor(utsDeploymentEnvironment(), STS_URL);
}
