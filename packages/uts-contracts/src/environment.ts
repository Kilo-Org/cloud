import {
  localServiceOrigin,
  StsEnvironmentSchema,
  type StsEnvironment,
} from '@kilocode/sts-contracts';

export {
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
} from '@kilocode/sts-contracts/service-names';

export const UtsEnvironmentSchema = StsEnvironmentSchema;
export type UtsEnvironment = StsEnvironment;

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

/** The synthetic account the development hand-off signs in. */
export const DEV_ACCOUNT_ID = `dev:${UTS_MINT_DEPLOYMENTS.development}`;

/** The production app origin, the passkey relying party in production. */
export const PRODUCTION_APP_URL = 'https://app.kilo.ai';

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

export type UtsEndpoints = {
  /** The exact `iss` of every token this environment's UTS signs (design 7). */
  issuer: string;
  /** Origin of the feed Worker, which serves both the key set and the revocation feed. */
  feedOrigin: string;
  /** The `jwks_uri` of the issuer's metadata. */
  jwksUri: string;
};

function endpoints(issuer: string, feedOrigin: string): UtsEndpoints {
  return { issuer, feedOrigin, jwksUri: `${feedOrigin}${UTS_JWKS_PATH}` };
}

/**
 * Where each environment's UTS lives. The mint Worker serves the issuer origin; the feed Worker,
 * which runs without placement, serves the key set and the revocation feed. Development is
 * `wrangler dev` on fixed ports.
 */
export const UTS_ENDPOINTS: Readonly<Record<UtsEnvironment, UtsEndpoints>> = {
  production: endpoints('https://uts.kiloapps.io', 'https://uts-feed.kiloapps.io'),
  development: endpoints(localServiceOrigin(8800), localServiceOrigin(8801)),
};
