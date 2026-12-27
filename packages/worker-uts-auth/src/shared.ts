import {
  UTS_ENDPOINTS,
  UtsEnvironmentSchema,
  feedReaderSources,
  resourceOriginOf,
  type FeedReaderBinding,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { NO_STORE_HEADERS, bearerChallengeHeader } from '@kilocode/sts-contracts/service-names';
import {
  createVerifier,
  type RecordCheckResult,
  type UtsScopeRegistry,
  type Verifier,
  type VerifySuccess,
  type WaitUntil,
} from '@kilocode/verify';
import { classifyBearerFamily } from '@kilocode/verify/bearer-family';
import { runWithFeedAuthWaitUntil, type FeedAuth } from './feed-auth';

export { NO_STORE_HEADERS };

const MAX_AUTHORITY_PARTITIONS = 16;

/** The verified claims of a UTS access token. */
export type UtsAccessTokenClaims = Extract<VerifySuccess, { credential: 'access_token' }>['claims'];

/**
 * The binding of the feed Worker's `FeedReader` entrypoint (`props.caller` = the Worker's own
 * deployed name). Phase 3 serves the key set beside the feed, so a key-set refresh reads only the
 * key set, and the cold-start bootstrap reads all three at once.
 */
export type UtsFeedBinding = FeedReaderBinding;

/** What one Worker deployment configures for its user routes. */
export type UserBearerEnv = {
  /** `WORKER_ENV` or `ENVIRONMENT`. */
  environment: string | undefined;
  /** `UTS_FEED`; absent in a deployment that has no feed binding. */
  feed: UtsFeedBinding | undefined;
  feedAuth?: FeedAuth | undefined;
};

/** RFC 9728 metadata path; the challenge of every UTS 401 names it. */
export const RESOURCE_METADATA_PATH = '/.well-known/oauth-protected-resource';

/** Only the direct workflow mint profile, never a child, targeted or runtime grant. */
export const WORKFLOW_CLAIMS = new Set([
  'iss',
  'exp',
  'aud',
  'sub',
  'client_id',
  'iat',
  'jti',
  'scope',
  'org',
  'act',
  'req',
  'sid',
  'env',
  'workflow_grant',
]);

/** Shared RFC 6750 challenge: `resource_metadata` is named only when metadata is served. */
export function bearerChallenge(metadataUrl: string | null, insufficientScope?: string) {
  const code = insufficientScope === undefined ? 'invalid_token' : 'insufficient_scope';
  const body: Record<string, string> =
    insufficientScope === undefined ? { error: code } : { error: code, scope: insufficientScope };
  return {
    status: insufficientScope === undefined ? 401 : 403,
    code,
    header: bearerChallengeHeader({
      error: code,
      ...(insufficientScope === undefined ? {} : { scope: insufficientScope }),
      resourceMetadataUrl: metadataUrl,
    }),
    body,
  };
}

/**
 * The family a bearer belongs to, read from its shape before any verification, so each credential
 * reaches exactly one verifier: a `kilo_pat_` PAT, a `kilo_bot_` org bot key, or a compact JWS
 * whose header names EdDSA or ML-DSA-87 and `typ: at+jwt` is UTS; every other bearer is legacy, which verifies
 * HS256 only. A failure in one family never retries in the other.
 */
export function userBearerFamily(
  token: string,
  header?: Readonly<Record<string, unknown>> | null
): 'legacy' | 'uts' {
  return classifyBearerFamily(token, header);
}

/**
 * The UTS environment of a Worker deployment, from its own `WORKER_ENV` or `ENVIRONMENT` var, never
 * from a request. Any other value has no UTS issuer, so the Worker accepts no UTS token.
 */
export function utsEnvironmentOf(value: string | undefined): UtsEnvironment | null {
  const parsed = UtsEnvironmentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Memoize the audience's resource origin per environment. */
export function createUtsOriginResolver(
  audience: string,
  customResourceOriginOf?: (environment: UtsEnvironment) => string | null
): (environment: UtsEnvironment) => string | null {
  const resolve =
    customResourceOriginOf ?? (environment => resourceOriginOf(environment, audience));
  const origins = new Map<UtsEnvironment, string | null>();
  return environment => {
    if (!origins.has(environment)) origins.set(environment, resolve(environment));
    return origins.get(environment) ?? null;
  };
}

/** The RFC 9728 metadata URL this deployment serves, or null while it serves 404. */
export function metadataUrl(resourceOrigin: string | null, feed?: UtsFeedBinding): string | null {
  return resourceOrigin !== null && feed !== undefined
    ? `${resourceOrigin}${RESOURCE_METADATA_PATH}`
    : null;
}

/** The RFC 9728 metadata response: 200 naming the resource, issuer and scopes, or 404. */
export function utsMetadataResponse(
  env: UserBearerEnv,
  originOf: (environment: UtsEnvironment) => string | null,
  scopesSupported: () => readonly string[]
): Response {
  const environment = utsEnvironmentOf(env.environment);
  const resourceOrigin = environment === null ? null : originOf(environment);
  if (environment === null || resourceOrigin === null || env.feed === undefined) {
    return Response.json({ error: 'not_found' }, { status: 404, headers: NO_STORE_HEADERS });
  }
  const metadata = {
    resource: resourceOrigin,
    authorization_servers: [UTS_ENDPOINTS[environment].issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: [...new Set(scopesSupported())],
  };
  return Response.json(metadata, { headers: { 'cache-control': 'public, max-age=300' } });
}

/** Memoize UTS verifiers per feed sources and partition key, evicting the oldest past the cap. */
export function createUtsVerifierCache(config: {
  audience: string;
  scopeRegistry: UtsScopeRegistry;
  pat?: { workload?: string };
}) {
  const verifiers = new WeakMap<
    ReturnType<typeof feedReaderSources>,
    Map<string, Verifier<boolean>>
  >();
  return (
    target: {
      environment: UtsEnvironment;
      resourceOrigin: string | null;
      feed: UtsFeedBinding;
      feedAuth?: FeedAuth | undefined;
    },
    partitionKey: string
  ): Verifier<boolean> => {
    const sources = feedReaderSources(target.feed, target.feedAuth);
    const held = verifiers.get(sources)?.get(partitionKey);
    if (held !== undefined) return held;
    const pat = config.pat && {
      workload: config.pat.workload ?? config.audience,
      // Default fallback; every `decide()` call passes its own request-bound `patLookup`.
      lookup: async () => ({ status: 'unavailable' as const, retryAfterSeconds: 2 }),
    };
    const url = metadataUrl(target.resourceOrigin, target.feed);
    // UTS issuer only: an STS token fails its issuer check and a PAT gets 401 unless `pat` is set.
    // The library refuses a token whose `env` claim is not this environment.
    const verifier = createVerifier({
      audience: config.audience,
      environment: target.environment,
      ...(url === null ? {} : { resourceMetadataUrl: url }),
      uts: {
        issuer: UTS_ENDPOINTS[target.environment].issuer,
        jwks: sources.jwks,
        revocation: sources.feed,
        bootstrap: sources.bootstrap,
        scopeRegistry: config.scopeRegistry,
        ...(pat === undefined ? {} : { pat }),
      },
    });
    const partitions = verifiers.get(sources) ?? new Map<string, Verifier<boolean>>();
    verifiers.set(sources, partitions);
    if (partitions.size >= MAX_AUTHORITY_PARTITIONS) {
      const oldest = partitions.keys().next();
      if (oldest.done !== true) partitions.delete(oldest.value);
    }
    partitions.set(partitionKey, verifier);
    return verifier;
  };
}

/** Run a record revocation check under feed-auth waitUntil, or report the feed unavailable. */
export function runUtsRecordCheck<T extends { feedAuth?: FeedAuth }, R extends RecordCheckResult>(
  target: T | null,
  waitUntil: WaitUntil,
  check: (target: T) => Promise<R>
): Promise<R | RecordCheckResult> {
  return target === null
    ? Promise.resolve({ ok: false, status: 503, reason: 'revocation_unavailable' })
    : runWithFeedAuthWaitUntil(target.feedAuth, waitUntil, () => check(target));
}
