import {
  UtsEnvironmentSchema,
  type FeedReaderBinding,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { NO_STORE_HEADERS, bearerChallengeHeader } from '@kilocode/sts-contracts/service-names';
import type { VerifySuccess } from '@kilocode/verify';
import { classifyBearerFamily } from '@kilocode/verify/bearer-family';
import type { FeedAuth } from './feed-auth';

export { NO_STORE_HEADERS };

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
