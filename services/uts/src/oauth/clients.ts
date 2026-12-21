import type { UtsEnvironment, UtsFirstPartyClient } from '@kilocode/uts-contracts';
import {
  firstPartyClient,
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
import {
  THIRD_PARTY_CLIENT_ID_MAX_LENGTH,
  THIRD_PARTY_CLIENT_ID_PATTERN,
  matchesRegisteredThirdPartyRedirect,
} from '../third-party/metadata';
import { oauthError } from './errors';
import type { Params } from './params';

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
export type RedirectRule =
  | { kind: 'loopback'; path: string }
  | { kind: 'private_use_scheme'; uri: string }
  | { kind: 'https' };

export type FirstPartyClient = {
  clientId: string;
  name: string;
  clientClass: 'desktop' | 'mobile';
  redirect: RedirectRule;
  /** Whether the client may sign in with the RFC 8628 device grant (design 5.5). */
  deviceGrant: boolean;
  /**
   * `required`: design 5.5 asks the client for device attestation (App Attest, Play Integrity) at
   * each code exchange (src/attest/gate.ts), so the authorization endpoint serves the client only
   * where the environment's attestation policy allows it (`clientServedIn`). `none`: no
   * attestation.
   */
  attestation: 'required' | 'none';
};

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
    const client: FirstPartyClient = {
      clientId: catalog.clientId,
      name: catalog.name,
      clientClass: catalog.clientClass,
      redirect: catalog.redirect,
      deviceGrant: catalog.deviceGrant,
      attestation: catalog.attestation,
    };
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

/**
 * The client-kind dispatch whose redirect URIs `redirectUri` is checked against. Callers resolve
 * the client first; this keeps authorization and logout enforcement on one rule set.
 */
export type ClientRedirectTarget =
  | {
      kind: 'confidential_web';
      client: Extract<UtsFirstPartyClient, { kind: 'confidential_web' }>;
    }
  | { kind: 'first_party'; client: FirstPartyClient }
  | { kind: 'preregistered_third_party' }
  | { kind: 'third_party'; redirectUris: readonly string[] };

/** True when `redirectUri` is registered for `target`'s client kind. */
export function isRegisteredClientRedirect(
  target: ClientRedirectTarget,
  redirectUri: string,
  config: Pick<UtsConfig, 'environment' | 'extensionRedirectUris'>
): boolean {
  switch (target.kind) {
    case 'confidential_web':
      return isRegisteredWebRedirect(target.client, config.environment, redirectUri);
    case 'first_party':
      return isRegisteredRedirect(target.client, redirectUri, config);
    case 'preregistered_third_party':
      return isPreregisteredThirdPartyRedirect(redirectUri);
    case 'third_party':
      return matchesRegisteredThirdPartyRedirect(target.redirectUris, redirectUri);
  }
}
