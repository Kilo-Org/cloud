import {
  UtsEnvironmentSchema,
  decodeBase64Url,
  type FeedReaderBinding,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { VerifySuccess } from '@kilocode/verify';
import type { FeedAuth } from './feed-auth';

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

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const UTS_PAT_PREFIX = 'kilo_pat_';
const UTS_BOT_KEY_PREFIX = 'kilo_bot_';

function base64UrlJson(segment: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) return null;
  try {
    return JSON.parse(UTF8_DECODER.decode(decodeBase64Url(segment)));
  } catch {
    return null;
  }
}

/**
 * The family a bearer belongs to, read from its shape before any verification, so each credential
 * reaches exactly one verifier: a `kilo_pat_` PAT, a `kilo_bot_` org bot key, or a compact JWS
 * whose header names `EdDSA` and `typ: at+jwt` is UTS; every other bearer is legacy, which verifies
 * HS256 only. A failure in one family never retries in the other.
 */
export function userBearerFamily(
  token: string,
  header?: Readonly<Record<string, unknown>> | null
): 'legacy' | 'uts' {
  if (token.startsWith(UTS_PAT_PREFIX) || token.startsWith(UTS_BOT_KEY_PREFIX)) return 'uts';
  let parsed: unknown = header ?? null;
  if (header === undefined) {
    const parts = token.split('.');
    parsed = parts.length === 3 ? base64UrlJson(parts[0] ?? '') : null;
  }
  return typeof parsed === 'object' &&
    parsed !== null &&
    'alg' in parsed &&
    parsed.alg === 'EdDSA' &&
    'typ' in parsed &&
    parsed.typ === 'at+jwt'
    ? 'uts'
    : 'legacy';
}

/**
 * The UTS environment of a Worker deployment, from its own `WORKER_ENV` or `ENVIRONMENT` var, never
 * from a request. Any other value has no UTS issuer, so the Worker accepts no UTS token.
 */
export function utsEnvironmentOf(value: string | undefined): UtsEnvironment | null {
  const parsed = UtsEnvironmentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
