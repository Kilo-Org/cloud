import type { StsEnvironment } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { SECURE_PROXY_EXPECTED_ORIGIN } from '@kilocode/web-shared/lib/config.server';
import type { StsTokenFailure } from '@kilocode/web-shared/lib/sts-service-tokens';

/**
 * `SECURE_PROXY_EXPECTED_ORIGIN`: exactly an `https:` origin, no path, query, fragment or
 * credentials. The same value as the proxy's own `KILO_AI_GATEWAY_SECURE_PROXY_ORIGIN`.
 */
const ExpectedOriginSchema = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  } catch {
    return false;
  }
});

/** The configured `https:` origin, or null when unset or invalid: no token is ever sent. */
function expectedProxyOrigin(value: string | undefined): string | null {
  const parsed = ExpectedOriginSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** `url`'s origin, or null when it is not a URL: then it can satisfy no expected origin. */
function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export type SecureProxySenderFailure =
  /** Outside the `ai-gateway` build, which alone can hold the forward scope. */
  | 'not_ai_gateway'
  /** The proxy URL's origin is not `SECURE_PROXY_EXPECTED_ORIGIN`, or that is unset. */
  | 'proxy_origin_mismatch'
  /** This deployment has no STS environment (`stsEnvironmentOfDeployment` refused it). */
  | 'no_sts_environment'
  /** No token arrived within the cold wait; the in-flight mint runs on under `waitUntil`. */
  | 'credential_not_held'
  /** STS refused a token; a policy, identity or registry change fixes it, waiting does not. */
  | 'token_denied'
  /** STS gave no token in time, or the transport failed; a later request may succeed. */
  | 'token_unavailable';

export type SecureProxyCredential =
  /** `authorization` is the complete `Authorization` header value. */
  | { kind: 'ready'; authorization: string }
  | { kind: 'unavailable'; reason: SecureProxySenderFailure };

/** The deployment's runtime variables; `process.env` itself in production. */
export type SecureProxyRuntime = Readonly<Record<string, string | undefined>> & {
  VERCEL_ENV?: string;
  VERCEL_TARGET_ENV?: string;
};

export type SecureProxyCredentialOptions = {
  /** The exact proxy destination (`provider.secureProxy.url`). */
  proxyUrl: string;
  /** The request's abort signal: a client that went away or a spent budget ends the cold wait. */
  signal?: AbortSignal;
  /** The deployment's runtime variables; `process.env` by default. */
  runtime?: SecureProxyRuntime;
};

/** Reported once per reason and process: this runs on the LLM request path. */
const reported = new Set<SecureProxySenderFailure>();

function unavailable(
  reason: SecureProxySenderFailure,
  detail: { failure?: StsTokenFailure } = {}
): SecureProxyCredential {
  if (!reported.has(reason)) {
    reported.add(reason);
    // Only the reason; never the token, the secret or an error message.
    console.warn('[secure-proxy-sender] no credential for the secure proxy forward', {
      reason,
      ...detail,
    });
  }
  return { kind: 'unavailable', reason };
}

/**
 * The `Authorization` value of one forward through the secure proxy. The gateway reads a held token
 * without waiting, and a cold instance waits at most the mint bound
 * (`SECURE_PROXY_COLD_TOKEN_WAIT_MS` in `secure-proxy-sts.ts`), or less when `options.signal`
 * aborts: with no token by then the caller refuses the forward while the mint it started runs on.
 * No mint runs unbounded on the request path.
 */
export async function secureProxyCredential(
  options: SecureProxyCredentialOptions
): Promise<SecureProxyCredential> {
  const destination = expectedProxyOrigin(SECURE_PROXY_EXPECTED_ORIGIN);
  if (destination === null || originOf(options.proxyUrl) !== destination) {
    return unavailable('proxy_origin_mismatch');
  }
  // Literal `process.env` access, so Next inlines the value `apps/ai-gateway/next.config.mjs`
  // sets at build time (`web-internal-sts.ts` does the same).
  if (process.env.KILO_STS_WORKLOAD !== 'ai-gateway') return unavailable('not_ai_gateway');
  // Load the STS transport only when the gateway needs to forward through the proxy.
  const { stsEnvironmentOfDeployment } =
    await import('@kilocode/web-shared/lib/sts-secret-transport');
  let environment: StsEnvironment;
  try {
    environment = stsEnvironmentOfDeployment(options.runtime ?? process.env);
  } catch {
    return unavailable('no_sts_environment');
  }
  const { secureProxyToken } = await import('./secure-proxy-sts');
  const read = await secureProxyToken(environment, { signal: options.signal });
  switch (read.kind) {
    case 'token':
      return { kind: 'ready', authorization: `Bearer ${read.token}` };
    case 'not_held':
      return unavailable('credential_not_held');
    case 'failed':
      return unavailable(read.failure.reason === 'denied' ? 'token_denied' : 'token_unavailable', {
        failure: read.failure,
      });
  }
}
