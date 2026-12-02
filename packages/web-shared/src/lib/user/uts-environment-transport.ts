import 'server-only';
import { STS_ISSUERS, type StsEnvironment } from '@kilocode/sts-contracts';
import {
  UTS_ENDPOINTS,
  UTS_FEED_AUDIENCE,
  UTS_FEED_READ_SCOPE,
  httpsFeedSources,
  utsScopeEntry,
  type FeedFetch,
  type PatLookupBinding,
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
   * The mint Worker's hash-only PAT lookup, when this deployment is granted one. The mint Worker
   * serves it as the named entrypoint `PatLookup` over a Workers service binding and answers only
   * the callers its environment lists (`PAT_LOOKUP_CALLERS`: empty in staging and production until
   * a verifier is enabled). A Vercel deployment binds no service and UTS serves no HTTPS lookup
   * route, so both web receivers take `null` and a PAT is refused with 401 until the grant exists.
   */
  patLookup: PatLookupBinding | null;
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

/** A bare loopback `http:` origin: the issuer `sts-local` serves. */
const LOOPBACK_STS_URL = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/;

/** A preview cannot opt into another environment's issuer or feed. */
export function utsDeploymentEnvironment(
  env: Readonly<Record<string, string | undefined>> = process.env
): UtsEnvironment | null {
  const { VERCEL: vercel, VERCEL_ENV: environment, VERCEL_TARGET_ENV: target } = env;
  if (environment === 'production' && target === 'production') return 'production';
  if (environment === 'preview' && target === 'staging') return 'staging';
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
    try {
      token = await Promise.race([readToken(), aborted.promise]);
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

export function utsEnvironmentTransportFor(
  environment: UtsEnvironment | null,
  stsUrl: string,
  patLookup: PatLookupBinding | null = null
): UtsEnvironmentTransportConfig {
  if (environment === null) {
    return { status: 'unconfigured', reason: 'no UTS environment for this deploy target' };
  }
  // A local development run names the loopback issuer its own `sts-local` serves, so the local Web
  // and the local feed share one issuer; every other environment pins the STS issuer of its
  // environment. All environments require an authenticated feed; only the public key set is
  // readable without a workload token.
  const stsEnvironment: StsEnvironment = environment === 'production' ? 'production' : 'staging';
  const local = environment !== 'production' && LOOPBACK_STS_URL.test(stsUrl);
  if (!local && stsUrl !== STS_ISSUERS[stsEnvironment]) {
    return { status: 'unconfigured', reason: `STS_URL is not the ${environment} STS issuer` };
  }
  const endpoints = UTS_ENDPOINTS[environment];
  const readToken = async () =>
    local
      ? stsServiceTokenFrom(stsUrl, FEED_READ_TOKEN)
      : stsServiceToken(stsEnvironment, FEED_READ_TOKEN);
  const feed = httpsFeedSources(endpoints.feedOrigin, workloadFeedFetch(readToken));
  return {
    status: 'configured',
    transport: {
      issuer: endpoints.issuer,
      environment,
      jwks: httpJwksSource(endpoints.feedOrigin, keySetFetch),
      revocation: feed.feed,
      bootstrap: feed.bootstrap,
      scopeRegistry,
      patLookup,
      prewarmFeedToken: feedTokenPrewarm(readToken),
    },
  };
}

let config: UtsEnvironmentTransportConfig | undefined;

export function utsEnvironmentTransport(): UtsEnvironmentTransportConfig {
  return (config ??= utsEnvironmentTransportFor(utsDeploymentEnvironment(), STS_URL));
}
