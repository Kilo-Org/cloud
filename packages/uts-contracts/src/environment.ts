import { z } from 'zod';

export const UtsEnvironmentSchema = z.enum(['production', 'development']);
export type UtsEnvironment = z.infer<typeof UtsEnvironmentSchema>;

/**
 * The mint Worker's deployed name in each environment: the `props.caller` its service bindings
 * carry to other Workers' named entrypoints, such as the Notifications Worker's `SecurityNotices`.
 * `services/uts/test/repo` fails when the mint Worker's wrangler config deploys other names.
 */
export const UTS_MINT_DEPLOYMENTS: Readonly<Record<UtsEnvironment, string>> = {
  production: 'uts',
  development: 'uts-local',
};

/** The feed Worker's deployed name and its `props.caller` on bindings to the mint Worker. */
export const FEED_DEPLOYMENTS: Readonly<Record<UtsEnvironment, string>> = {
  production: 'uts-feed',
  development: 'uts-feed-local',
};

/** Path of the UTS key set on the feed Worker's origin. */
export const UTS_JWKS_PATH = '/.well-known/jwks.json';

/** RFC 8414 section 3: the metadata of an issuer without a path component. */
export const UTS_AUTHORIZATION_SERVER_METADATA_PATH = '/.well-known/oauth-authorization-server';

/** OIDC Discovery 1.0 section 4: the OpenID Provider metadata of the issuer. */
export const UTS_OPENID_CONFIGURATION_PATH = '/.well-known/openid-configuration';

/**
 * Design 5.7: a verifier keeps the key set 5 minutes and may serve it up to a day on error. The
 * feed Worker sends these limits beside `Age` (RFC 9111 section 5.1), so a standard cache counts
 * the age once, and cuts them so that a standard cache keeps no key longer than its 24-hour hold.
 */
export const UTS_JWKS_MAX_AGE_SECONDS = 300;
export const UTS_JWKS_STALE_IF_ERROR_SECONDS = 24 * 60 * 60;

/**
 * Response header with the seconds since the oldest keys in the key set were read from their
 * signer object. `Age` counts from the newest read, which says when the set last got fresh keys,
 * and drives the 5-minute lifetime; this header drives only the verifier's 24-hour last-good limit,
 * so one failing signer neither expires every response nor keeps any key past 24 hours after its
 * last good read (design 5.7, 7, decision Q55).
 */
export const UTS_JWKS_OLDEST_AGE_HEADER = 'Kilo-Key-Set-Oldest-Age';

/**
 * Response header with the absolute time (integer epoch seconds) the oldest keys in the key set
 * were read from their signer object. Unlike the relative oldest age, it does not grow younger
 * while an HTTP cache holds the response, so a verifier can bound a removed key's last-good
 * hold to its true read time plus 24 hours even through a caching proxy.
 */
export const UTS_JWKS_OLDEST_READ_AT_HEADER = 'Kilo-Key-Set-Oldest-Read-At';

/**
 * Response header naming the signer objects whose keys in this key set are not this read's answer:
 * comma-separated signer indices, omitted when every signer answered. A verifier treats a `kid` of
 * one as unavailable (503) rather than unknown (401), so a transient signer failure never retires a
 * grant whose token key simply could not be read (design 5.7).
 */
export const UTS_JWKS_INCOMPLETE_SIGNERS_HEADER = 'Kilo-Key-Set-Incomplete-Signers';

export type UtsEndpoints = {
  /** The exact `iss` of every token this environment's UTS signs (design 7). */
  issuer: string;
  /** Origin of the feed Worker, which serves the key set and, later, the revocation feed. */
  feedOrigin: string;
  /** The `jwks_uri` of the issuer's metadata. */
  jwksUri: string;
};

function endpoints(issuer: string, feedOrigin: string): UtsEndpoints {
  return { issuer, feedOrigin, jwksUri: `${feedOrigin}${UTS_JWKS_PATH}` };
}

/**
 * Where each environment's UTS lives. The mint Worker serves the issuer origin; the feed Worker,
 * which runs without placement, serves the key set. Development is `wrangler dev` on fixed ports.
 */
export const UTS_ENDPOINTS: Readonly<Record<UtsEnvironment, UtsEndpoints>> = {
  production: endpoints('https://uts.kiloapps.io', 'https://uts-feed.kiloapps.io'),
  development: endpoints('http://localhost:8800', 'http://localhost:8801'),
};
