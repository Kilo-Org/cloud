import 'server-only';
import { STS_ISSUERS, STS_UTS_PAT_LOOKUP, type StsEnvironment } from '@kilocode/sts-contracts';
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
import { httpsPatLookup } from '@kilocode/web-shared/lib/user/uts-pat-lookup';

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
   * The mint Worker's hash-only PAT lookup, when this deployment is admitted to it. `UTS_PAT_LOOKUP`
   * selects the HTTPS source at the mint Worker's issuer, whose one PAT target comes from this
   * deployment's own STS workload token; a Worker deployment may instead pass the `PatLookup`
   * entrypoint binding. Unset (the default) leaves both receivers without a PAT port, so a PAT is
   * refused with 401 `pat_not_accepted` before any key-set, feed or lookup read.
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

/** The closed set of `UTS_PAT_LOOKUP` values: only `on` builds the lookup source. */
export const UTS_PAT_LOOKUP_ENV = 'UTS_PAT_LOOKUP';

/** Whether this deployment is admitted to the mint Worker's PAT lookup. Unset means no port. */
export function utsPatLookupEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return env[UTS_PAT_LOOKUP_ENV] === 'on';
}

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
  patLookup?: PatLookupBinding | null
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
  // The PAT lookup is its own caller: the token names this deployment's workload and the lookup
  // scope, so the mint Worker decides the one PAT target it may ask about.
  const patSource =
    patLookup !== undefined
      ? patLookup
      : utsPatLookupEnabled()
        ? httpsPatLookup(endpoints.issuer, () =>
            local
              ? stsServiceTokenFrom(stsUrl, STS_UTS_PAT_LOOKUP)
              : stsServiceToken(stsEnvironment, STS_UTS_PAT_LOOKUP)
          )
        : null;
  return {
    status: 'configured',
    transport: {
      issuer: endpoints.issuer,
      environment,
      jwks: httpJwksSource(endpoints.feedOrigin, keySetFetch),
      revocation: feed.feed,
      bootstrap: feed.bootstrap,
      scopeRegistry,
      patLookup: patSource,
      prewarmFeedToken: feedTokenPrewarm(readToken),
    },
  };
}

let config: UtsEnvironmentTransportConfig | undefined;

export function utsEnvironmentTransport(): UtsEnvironmentTransportConfig {
  return (config ??= utsEnvironmentTransportFor(utsDeploymentEnvironment(), STS_URL));
}
