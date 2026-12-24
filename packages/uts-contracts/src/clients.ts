import {
  KILO_CLI_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_PI_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
} from './client-ids';
import type { UtsEnvironment } from './environment';
import { resourceOriginOf } from './oauth';
import { KILO_API_AUDIENCE } from './scopes';

export {
  KILO_CLI_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_PI_CLIENT_ID,
  KILO_WEB_CLIENT_ID,
} from './client-ids';

export const UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS = [
  'https://uts.kiloapps.io/oauth/clients/omp',
  'https://uts.kiloapps.io/oauth/clients/opencode',
  'https://uts.kiloapps.io/oauth/clients/openclaw',
  'https://uts.kiloapps.io/oauth/clients/hermes',
] as const;

export type UtsPreregisteredThirdPartyClientId =
  (typeof UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS)[number];

export function isPreregisteredThirdPartyClientId(
  clientId: string
): clientId is UtsPreregisteredThirdPartyClientId {
  return UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS.some(id => id === clientId);
}

/**
 * URL prefix for third-party clients created via loopback-only RFC 7591 dynamic client
 * registration (`POST /register`). Disjoint from `/oauth/clients/<slug>` preregistered IDs and
 * from external CIMD URLs (which cannot use a Kilo domain).
 */
export const UTS_DYNAMIC_THIRD_PARTY_CLIENT_ID_PREFIX = 'https://uts.kiloapps.io/oauth/dcr/';

const DYNAMIC_THIRD_PARTY_CLIENT_ID_PATTERN =
  /^https:\/\/uts\.kiloapps\.io\/oauth\/dcr\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function isDynamicThirdPartyClientId(clientId: string): boolean {
  return DYNAMIC_THIRD_PARTY_CLIENT_ID_PATTERN.test(clientId);
}

export type ClientIdMetadataUrlProblem =
  | 'not a URL'
  | 'not HTTPS'
  | 'not in canonical form'
  | 'carries credentials'
  | 'names a port'
  | 'has a query or fragment'
  | 'has no path';

/**
 * Why `clientId` is not a Client ID Metadata Document URL: a canonical HTTPS URL with a non-root
 * path and no credentials, explicit port, query or fragment, or null when the URL shape is valid.
 * Callers that also require a public host add that policy separately.
 */
export function clientIdMetadataUrlProblem(clientId: string): ClientIdMetadataUrlProblem | null {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return 'not a URL';
  }
  if (url.protocol !== 'https:') return 'not HTTPS';
  if (url.href !== clientId) return 'not in canonical form';
  if (url.username !== '' || url.password !== '') return 'carries credentials';
  if (url.port !== '') return 'names a port';
  // `URL` reports an empty trailing `?` or `#` as no query or fragment, yet keeps it in `href`.
  if (clientId.includes('?') || clientId.includes('#')) return 'has a query or fragment';
  if (url.pathname === '/' || url.pathname === '') return 'has no path';
  return null;
}

/** True when `clientId` is a canonical Client ID Metadata Document URL by shape. */
export function isClientIdMetadataDocumentUrl(clientId: string): boolean {
  return clientIdMetadataUrlProblem(clientId) === null;
}

/**
 * UTS first-party clients (design 5.5, 5.9): pre-registered with a fixed client id. A public
 * native client authenticates with PKCE and a DPoP-bound grant and receives its code on a loopback
 * address (desktop), a private-use-scheme URI (mobile), or a browser-owned HTTPS URI (extension).
 * A confidential web client is a backend (the web BFF) that authenticates to the token
 * endpoint with a private-key JWT (RFC 7523, `private_key_jwt`) and receives its code on exact
 * HTTPS redirect URIs, one set per environment. The scope registry's `allowedClients` names these
 * ids; the authorization endpoint serves a client once it moves to UTS.
 */
export type UtsFirstPartyClient =
  | {
      kind: 'public_native';
      clientId: string;
      name: string;
      /** Sets the refresh grant's lifetimes (design 5.3). */
      clientClass: 'desktop' | 'mobile';
      redirect:
        | { kind: 'loopback'; path: string }
        | { kind: 'private_use_scheme'; uri: string }
        | { kind: 'https' };
      /**
       * Whether the client may sign in with the RFC 8628 device grant (design 5.5). The Worker's
       * `FIRST_PARTY_CLIENTS` is the authority; this copy lets a test hold the two lists equal.
       */
      deviceGrant: boolean;
      /**
       * `required`: design 5.5 asks the client for device attestation (`attestation.ts`), so the
       * authorization endpoint serves it only where the environment's attestation config is
       * complete, or in development with no attestation config at all (decision Q67).
       */
      attestation: 'required' | 'none';
    }
  | {
      kind: 'confidential_web';
      clientId: string;
      name: string;
      tokenEndpointAuthMethod: 'private_key_jwt';
      /** The exact redirect URIs the client may name, per environment. */
      redirectUris: Readonly<Record<UtsEnvironment, readonly string[]>>;
    };

export const KILO_EXTENSION_CALLBACK_PATH = 'kilo-account';

const KILO_EXTENSION_REMOTE_MCP_CALLBACK_PATH = 'remote-mcp';

const extensionRedirect = new RegExp(
  `^https://(?:[a-p]{32}\\.chromiumapp\\.org|[a-f0-9]{40}\\.extensions\\.allizom\\.org)/${KILO_EXTENSION_CALLBACK_PATH}$`,
  'u'
);

/** True when `uri` is the callback shape of a browser-owned extension redirect. */
export function isKiloExtensionRedirect(uri: string): boolean {
  return extensionRedirect.test(uri) && new URL(uri).href === uri;
}

/**
 * The released `kilo-extension` builds (design 5.5). The Chrome item's ID comes from the published
 * package key and the Firefox callback from the signed AMO artifact, both read back from the
 * artifacts themselves: neither is inferred from a build path or the add-on GUID. A development
 * run enrolls the local opt-in build's own read-back callback instead (`UTS_EXTENSION_REDIRECT_URIS`).
 */
export const KILO_EXTENSION_RELEASE_CHROME_ID = 'fpihhpdjnlhjpefblefklcegfmnmbmib';

/** The exact callbacks the two released builds receive. */
export const KILO_EXTENSION_RELEASE_REDIRECT_URIS: readonly string[] = [
  `https://${KILO_EXTENSION_RELEASE_CHROME_ID}.chromiumapp.org/${KILO_EXTENSION_CALLBACK_PATH}`,
  `https://aa52b06c217a8f9c076b8847f49ce11bed4f885a.extensions.allizom.org/${KILO_EXTENSION_CALLBACK_PATH}`,
];

/**
 * Client ID Metadata Document URL for the released browser extension's remote MCP OAuth client.
 * A CIMD-capable authorization server fetches the public client metadata from this URL.
 */
export const KILO_EXTENSION_REMOTE_MCP_CLIENT_METADATA_URL =
  'https://app.kilo.ai/.well-known/oauth-client/extension.json';

/** The exact remote MCP callbacks the two released builds receive, derived from the same builds. */
export const KILO_EXTENSION_REMOTE_MCP_RELEASE_REDIRECT_URIS: readonly string[] =
  KILO_EXTENSION_RELEASE_REDIRECT_URIS.map(uri =>
    uri.replace(`/${KILO_EXTENSION_CALLBACK_PATH}`, `/${KILO_EXTENSION_REMOTE_MCP_CALLBACK_PATH}`)
  );

/** True when `uri` is a released build's callback, which only a hosted environment registers. */
export function isKiloExtensionReleaseRedirect(uri: string): boolean {
  return KILO_EXTENSION_RELEASE_REDIRECT_URIS.includes(uri);
}

/** The loopback callback path of first-party desktop clients. */
export const KILO_NATIVE_LOOPBACK_CALLBACK_PATH = '/callback';

/** The mobile app's RFC 8252 private-use-scheme redirect URI. */
export const KILO_MOBILE_REDIRECT_URI = 'com.kilocode.kiloapp:/oauth/callback';

/** Where the web BFF receives the authorization code, on its own origin. */
export const KILO_WEB_CALLBACK_PATH = '/api/auth/uts/callback';

/**
 * The Web BFF callback on a development loopback: plain HTTP on `localhost` or `127.0.0.1`, any
 * port, exactly `KILO_WEB_CALLBACK_PATH`, no credentials, query or fragment. The parsed form must
 * be the sent form, so no normalization hides another target.
 */
export function isKiloWebLoopbackRedirect(redirectUri: string): boolean {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '127.0.0.1') &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === KILO_WEB_CALLBACK_PATH &&
    url.search === '' &&
    url.hash === '' &&
    url.href === redirectUri
  );
}

/**
 * RFC 8252 section 7.1: a reverse-domain private-use scheme, one slash, and one or more non-empty
 * path segments. Hyphenated scheme labels are valid; a single-label scheme, a two-slash URI, a
 * query or fragment suffix, and an empty or trailing path segment are not.
 */
const PRIVATE_USE_REDIRECT = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;

/** True when `uri` is a private-use-scheme redirect URI as RFC 8252 section 7.1 describes it. */
export function isPrivateUseRedirectUri(uri: string): boolean {
  return PRIVATE_USE_REDIRECT.test(uri);
}

/** The BFF's redirect URI: its callback path on the environment's `kilo-api` resource origin. */
function kiloWebRedirectUris(environment: UtsEnvironment): readonly string[] {
  const origin = resourceOriginOf(environment, KILO_API_AUDIENCE);
  return origin === null ? [] : [`${origin}${KILO_WEB_CALLBACK_PATH}`];
}

export const UTS_FIRST_PARTY_CLIENTS: readonly UtsFirstPartyClient[] = [
  {
    kind: 'public_native',
    clientId: KILO_CLI_CLIENT_ID,
    name: 'Kilo CLI',
    clientClass: 'desktop',
    redirect: { kind: 'loopback', path: KILO_NATIVE_LOOPBACK_CALLBACK_PATH },
    deviceGrant: true,
    attestation: 'none',
  },
  {
    kind: 'public_native',
    clientId: KILO_PI_CLIENT_ID,
    name: 'Kilo Pi',
    clientClass: 'desktop',
    redirect: { kind: 'loopback', path: KILO_NATIVE_LOOPBACK_CALLBACK_PATH },
    deviceGrant: true,
    attestation: 'none',
  },
  {
    kind: 'confidential_web',
    clientId: KILO_WEB_CLIENT_ID,
    name: 'Kilo web app',
    tokenEndpointAuthMethod: 'private_key_jwt',
    redirectUris: {
      production: kiloWebRedirectUris('production'),
      development: kiloWebRedirectUris('development'),
    },
  },
  {
    kind: 'public_native',
    clientId: KILO_MOBILE_CLIENT_ID,
    name: 'Kilo mobile app',
    clientClass: 'mobile',
    redirect: { kind: 'private_use_scheme', uri: KILO_MOBILE_REDIRECT_URI },
    deviceGrant: false,
    attestation: 'required',
  },
  {
    kind: 'public_native',
    clientId: KILO_EXTENSION_CLIENT_ID,
    name: 'Kilo browser extension',
    clientClass: 'desktop',
    redirect: { kind: 'https' },
    deviceGrant: false,
    attestation: 'none',
  },
];

/** The registered first-party client with `clientId`, or null. */
export function firstPartyClient(clientId: string): UtsFirstPartyClient | null {
  return UTS_FIRST_PARTY_CLIENTS.find(client => client.clientId === clientId) ?? null;
}
