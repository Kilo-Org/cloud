import type { UtsEnvironment, UtsFirstPartyClient } from '@kilocode/uts-contracts';
import {
  firstPartyClient,
  isPreregisteredThirdPartyClientId,
  KILO_CLI_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_PI_CLIENT_ID,
  isKiloExtensionReleaseRedirect,
  isKiloWebLoopbackRedirect,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';
import type { AttestationPolicy } from '../attest/config';
import { matchesPrivateUseRedirect } from '../signin/native/redirect';
import type { ThirdPartyClients } from '../third-party/clients';
import {
  THIRD_PARTY_CLIENT_ID_MAX_LENGTH,
  THIRD_PARTY_CLIENT_ID_PATTERN,
  isAllowedThirdPartyRedirect,
  matchesRegisteredThirdPartyRedirect,
} from '../third-party/metadata';
import type { ThirdPartyClientRecord } from '../third-party/store';
import { oauthError } from './errors';
import type { Param, Params } from './params';

/**
 * OAuth clients (design 5.9). A first-party client is pre-registered here with a fixed client id,
 * a client class (which sets its refresh lifetimes, design 5.3) and its redirect rule. A
 * third-party client uses either a pre-registered ID or the HTTPS URL of its Client ID Metadata
 * Document. The identity store holds both in `uts.third_party_clients`.
 */

/**
 * Where a first-party client receives its code. A desktop app uses a loopback address (RFC 8252
 * section 7.3): any port, the host `127.0.0.1` or `[::1]` (never `localhost`, RFC 8252 section
 * 8.3; confirm POSTs returning to `http://[::1]` use `ipv6LoopbackRedirectPage` so CSP
 * `form-action 'self'` stays strict), and a fixed path. Mobile uses a private-use scheme; the
 * browser extension uses a browser-owned HTTPS URL enrolled exactly for the environment.
 */
type UtsPublicNativeClient = Extract<UtsFirstPartyClient, { kind: 'public_native' }>;

export type RedirectRule = UtsPublicNativeClient['redirect'];

/**
 * An enrolled public native client (design 5.5): the contracts catalog owns its fields, including
 * `clientClass`, `deviceGrant` and `attestation`; this type is the map entry without the contract's
 * discriminant.
 */
export type FirstPartyClient = Omit<UtsPublicNativeClient, 'kind'>;

/**
 * The first-party clients (design 5.5): the CLI, which the VS Code and JetBrains extensions drive,
 * with the device grant as its fallback, and the mobile app, which signs in through the system
 * browser. A client joins this list when it moves to UTS. Exported for `test/repo`, which holds the
 * attestation-required ids equal to the backstop trigger's list (migration 0017).
 *
 * Enrollment stays explicit: a client added to the contracts catalog does not serve here until
 * its id joins the list below (and the parity test in `test/repo/scope-registry.test.ts` then
 * holds the two lists equal). The fields come from the catalog entry, so name, class, redirect,
 * device grant and attestation cannot drift apart.
 */
const ENROLLED_FIRST_PARTY_CLIENT_IDS = [
  KILO_CLI_CLIENT_ID,
  KILO_PI_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
] as const;

export const FIRST_PARTY_CLIENTS: ReadonlyMap<string, FirstPartyClient> = new Map(
  ENROLLED_FIRST_PARTY_CLIENT_IDS.map(clientId => {
    const catalog = firstPartyClient(clientId);
    if (catalog?.kind !== 'public_native') {
      throw new Error(`enrolled first-party client ${clientId} is not in the contracts catalog`);
    }
    const { kind: _kind, ...client } = catalog;
    return [clientId, client] as const;
  })
);

/**
 * Whether the authorization endpoint serves `client` under the environment's attestation policy.
 * A client that needs device attestation is refused wherever the attestation config is not
 * complete (src/attest/config.ts), so no grant exists for it there; every later step (refresh,
 * tickets) needs such a grant.
 */
export function clientServedIn(
  client: FirstPartyClient,
  attestation: AttestationPolicy['kind']
): boolean {
  return client.attestation === 'none' || attestation !== 'refused';
}

export type ClientIdentity =
  | { kind: 'first_party'; client: FirstPartyClient }
  | { kind: 'third_party'; clientId: string }
  | { kind: 'unknown' };

export function identifyClient(clientId: string): ClientIdentity {
  const client = FIRST_PARTY_CLIENTS.get(clientId);
  if (client !== undefined) return { kind: 'first_party', client };
  if (
    clientId.length <= THIRD_PARTY_CLIENT_ID_MAX_LENGTH &&
    THIRD_PARTY_CLIENT_ID_PATTERN.test(clientId)
  ) {
    return { kind: 'third_party', clientId };
  }
  return { kind: 'unknown' };
}

/**
 * The client a token, revocation or introspection request names. A public client identifies by
 * `client_id` alone (RFC 6749 section 2.3); an unknown client gets `invalid_client` (400, per
 * RFC 6749 section 5.2 when no HTTP `Authorization` header was used).
 */
export function requestClient(
  params: Params
): Exclude<ClientIdentity, { kind: 'unknown' }> | Response {
  const clientId = params.one('client_id');
  if (clientId.status !== 'present') {
    return oauthError('invalid_request', 400, 'client_id is required once');
  }
  const identity = identifyClient(clientId.value);
  if (identity.kind === 'unknown') return oauthError('invalid_client', 400, 'unknown client');
  return identity;
}

/** The first-party client a request names, or the error response; third-party clients refused. */
export function requestFirstPartyClient(params: Params): FirstPartyClient | Response {
  const identity = requestClient(params);
  if (identity instanceof Response) return identity;
  if (identity.kind !== 'first_party') {
    return oauthError('unauthorized_client', 400, 'this endpoint serves first-party clients only');
  }
  return identity.client;
}

/** Match the raw URI so an explicit port 80 works without allowing normalized spellings. */
export function isPreregisteredThirdPartyRedirect(redirectUri: string): boolean {
  const match = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/callback$/u.exec(
    redirectUri
  );
  return match !== null && Number(match[1]) <= 65535;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

/**
 * True when `redirectUri` is a loopback redirect on any port with the rule's path. The port is
 * always explicit; URL parsing drops the default `:80` (RFC 8252 section 7.3), so that port is
 * compared in the form the client sent.
 */
function isLoopbackRedirect(path: string, redirectUri: string): boolean {
  if (redirectUri.includes('?') || redirectUri.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return false;
  }
  const sent = url.port === '' ? `${url.protocol}//${url.host}:80${url.pathname}` : url.href;
  return (
    url.protocol === 'http:' &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === '' &&
    url.password === '' &&
    url.pathname === path &&
    url.search === '' &&
    url.hash === '' &&
    // The parsed form must be the sent form, so no normalization hides another target.
    sent === redirectUri
  );
}

/** True when `redirectUri` is the redirect `client` registered. */
export function isRegisteredRedirect(
  client: FirstPartyClient,
  redirectUri: string,
  config?: Pick<UtsConfig, 'environment' | 'extensionRedirectUris'>
): boolean {
  switch (client.redirect.kind) {
    case 'loopback':
      return isLoopbackRedirect(client.redirect.path, redirectUri);
    case 'private_use_scheme':
      return matchesPrivateUseRedirect(client.redirect.uri, redirectUri);
    case 'https':
      if (client.clientId !== KILO_EXTENSION_CLIENT_ID || config === undefined) return false;
      // A development run proves the local opt-in build's own identity; production registers the
      // two released builds' pinned callbacks (design 5.5).
      if (config.environment === 'development') {
        return (
          config.extensionRedirectUris?.includes(redirectUri) === true &&
          !isKiloExtensionReleaseRedirect(redirectUri)
        );
      }
      return config.environment === 'production' && isKiloExtensionReleaseRedirect(redirectUri);
  }
}

/**
 * True when `redirectUri` is one of the exact URIs the web client registered for `environment`.
 * In development the Web app may move with a port offset (`APP_URL_OVERRIDE`, `PORT`), so its
 * exact callback path is accepted on any HTTP `localhost` or `127.0.0.1` origin. Every deployed
 * environment keeps the registered URI, and the app itself still requires the exact origin it
 * derived.
 */
export function isRegisteredWebRedirect(
  client: Extract<UtsFirstPartyClient, { kind: 'confidential_web' }>,
  environment: UtsEnvironment,
  redirectUri: string
): boolean {
  if (client.redirectUris[environment].includes(redirectUri)) return true;
  return environment === 'development' && isKiloWebLoopbackRedirect(redirectUri);
}

export type WebRedirectResolution =
  | { status: 'resolved'; redirectUri: string }
  | { status: 'required' }
  | { status: 'unregistered' };

/**
 * Resolves the authorization redirect of the confidential web client `client` for `environment`.
 * An explicit `redirect_uri` must be registered for the environment (`isRegisteredWebRedirect`),
 * while an omitted one resolves to the sole registered URI (OAuth 2.1 section 4.1.1). A repeated
 * value or a client without exactly one registered URI on omission is refused.
 */
export function resolveWebRedirect(
  client: Extract<UtsFirstPartyClient, { kind: 'confidential_web' }>,
  environment: UtsEnvironment,
  redirectParam: Param
): WebRedirectResolution {
  if (redirectParam.status === 'repeated') return { status: 'required' };
  if (redirectParam.status === 'absent') {
    const registered = client.redirectUris[environment];
    if (registered.length !== 1) return { status: 'required' };
    return { status: 'resolved', redirectUri: registered[0] };
  }
  if (!isRegisteredWebRedirect(client, environment, redirectParam.value)) {
    return { status: 'unregistered' };
  }
  return { status: 'resolved', redirectUri: redirectParam.value };
}

/** The client a validated redirect belongs to, with its third-party preregistration state. */
export type RedirectClient =
  | {
      kind: 'first_party';
      client: FirstPartyClient;
      preregistered: false;
    }
  | {
      kind: 'confidential_web';
      client: Extract<UtsFirstPartyClient, { kind: 'confidential_web' }>;
      preregistered: false;
    }
  | { kind: 'third_party'; client: ThirdPartyClientRecord; preregistered: boolean };

/**
 * The outcome of `resolveClientRedirect`: the accepted redirect and its resolved client, or the
 * reason it was rejected. `endSession` selects the logout matching rules; authorize passes
 * `requireAuthorizationCode`.
 */
export type ClientRedirectResult =
  | { status: 'resolved'; redirectUri: string; client: RedirectClient }
  | { status: 'required' }
  | { status: 'unregistered' }
  | { status: 'unknown' }
  | { status: 'unauthorized_client'; client: ThirdPartyClientRecord; preregistered: boolean }
  | { status: 'refused'; reason: string }
  | { status: 'unavailable'; retryAfterSeconds: number }
  | { status: 'rate_limited'; retryAfterSeconds: number };

/**
 * The one client-kind dispatch for redirect URI validation at `/authorize` and `/logout`. The
 * confidential web client uses its per-environment list (`resolveWebRedirect`), an enrolled
 * first-party client its redirect rule (`isRegisteredRedirect`), and a third-party client its
 * preregistered loopback callback or its Client ID Metadata Document (`redirect_uris`, or at
 * logout the exact `post_logout_redirect_uris` list when the document names one).
 */
export async function resolveClientRedirect(options: {
  clientId: string;
  redirectParam: Param;
  config: Pick<UtsConfig, 'environment' | 'extensionRedirectUris'>;
  clients: ThirdPartyClients;
  address: string | null;
  endSession?: boolean;
  requireAuthorizationCode?: boolean;
}): Promise<ClientRedirectResult> {
  const { clientId, redirectParam, config, clients, address, endSession = false } = options;
  const webClient = firstPartyClient(clientId);
  if (webClient?.kind === 'confidential_web') {
    const resolution = resolveWebRedirect(webClient, config.environment, redirectParam);
    if (resolution.status === 'resolved') {
      return {
        status: 'resolved',
        redirectUri: resolution.redirectUri,
        client: { kind: 'confidential_web', client: webClient, preregistered: false },
      };
    }
    return resolution;
  }
  const identity = identifyClient(clientId);
  if (identity.kind === 'unknown') return { status: 'unknown' };
  if (identity.kind === 'first_party') {
    let redirectUri: string;
    if (redirectParam.status === 'present') {
      redirectUri = redirectParam.value;
    } else if (
      !endSession &&
      redirectParam.status === 'absent' &&
      identity.client.redirect.kind === 'private_use_scheme'
    ) {
      // OAuth 2.1 section 4.1.1: a client with exactly one registered redirect URI may omit it.
      redirectUri = identity.client.redirect.uri;
    } else {
      return { status: 'required' };
    }
    if (!isRegisteredRedirect(identity.client, redirectUri, config)) {
      return { status: 'unregistered' };
    }
    return {
      status: 'resolved',
      redirectUri,
      client: { kind: 'first_party', client: identity.client, preregistered: false },
    };
  }
  const resolved = await clients(clientId, address);
  switch (resolved.kind) {
    case 'unavailable':
      return { status: 'unavailable', retryAfterSeconds: resolved.retryAfterSeconds };
    case 'rate_limited':
      return { status: 'rate_limited', retryAfterSeconds: resolved.retryAfterSeconds };
    case 'refused':
      return { status: 'refused', reason: resolved.reason };
    case 'client': {
      const record = resolved.client;
      const preregistered = isPreregisteredThirdPartyClientId(clientId);
      if (!endSession && options.requireAuthorizationCode && !record.authorizationCode) {
        return { status: 'unauthorized_client', client: record, preregistered };
      }
      let redirectUri: string;
      if (redirectParam.status === 'present') {
        redirectUri = redirectParam.value;
        const valid = preregistered
          ? isPreregisteredThirdPartyRedirect(redirectUri)
          : endSession && record.postLogoutRedirectUris !== undefined
            ? // OIDC RP-Initiated Logout 1.0 §2: declared `post_logout_redirect_uris` require an
              // exact registered match (including port on loopback URIs).
              isAllowedThirdPartyRedirect(redirectUri) &&
              record.postLogoutRedirectUris.includes(redirectUri)
            : matchesRegisteredThirdPartyRedirect(record.redirectUris, redirectUri);
        if (!valid) return { status: 'unregistered' };
      } else if (
        !endSession &&
        redirectParam.status === 'absent' &&
        !preregistered &&
        record.redirectUris.length === 1 &&
        isAllowedThirdPartyRedirect(record.redirectUris[0])
      ) {
        // OAuth 2.1 section 4.1.1: a CIMD client with exactly one registered redirect URI may
        // omit `redirect_uri` at the authorization endpoint.
        redirectUri = record.redirectUris[0];
      } else {
        return { status: 'required' };
      }
      return {
        status: 'resolved',
        redirectUri,
        client: { kind: 'third_party', client: record, preregistered },
      };
    }
  }
}
