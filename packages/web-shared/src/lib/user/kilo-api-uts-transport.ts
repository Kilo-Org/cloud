import 'server-only';
import {
  MAX_AUTHORIZATION_LENGTH,
  PAT_PREFIX,
  createVerifier,
  type Verifier,
  type VerifyResult,
  type WaitUntil,
} from '@kilocode/verify';
import { resourceOriginOf, UTS_FEED_HTTPS_WORKLOADS } from '@kilocode/uts-contracts';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  KILO_API_RESOURCE_METADATA_PATH,
  type KiloApiUtsRoute,
  type KiloApiUtsTransport,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  utsEnvironmentTransport,
  type UtsEnvironmentTransportConfig,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  WEB_PAT_WORKLOAD,
  utsPatAcceptEnabled,
  utsPatConfig,
} from '@kilocode/web-shared/lib/user/uts-pat-verification';

/**
 * The UTS side of the `kilo-api` bearer gate: the family check, the verifier and its transport.
 * `getUserFromAuth` imports this module only once the mode admits UTS, so the default
 * `legacy-only` mode never loads the verifier, the key set code or the STS client.
 */

/** Longest encoded JWS header the family check reads; an access-token header is far shorter. */
const MAX_ENCODED_HEADER_LENGTH = 512;

function decodeSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function utsProtectedHeader(segment: string): boolean {
  const header = decodeSegment(segment);
  return (
    typeof header === 'object' &&
    header !== null &&
    'alg' in header &&
    header.alg === 'EdDSA' &&
    'typ' in header &&
    header.typ === 'at+jwt'
  );
}

/**
 * The family a presented bearer belongs to, read from its shape before any verification, so each
 * credential reaches exactly one verifier: a `kilo_pat_` PAT or a JWS whose header names `EdDSA`
 * and `typ: at+jwt` is UTS; every other bearer is legacy, which verifies HS256 only, so no token
 * the legacy path accepts is ever UTS. Only the header segment is read, and at most
 * `MAX_ENCODED_HEADER_LENGTH` characters of it. A failure in one family never retries in the other.
 *
 * A truncated compact JWS whose delimiter is missing still names its family when the whole bearer
 * is an intact UTS protected header: it is UTS, so a dual mode refuses it as a UTS credential
 * instead of letting a failed UTS presentation reach legacy admission or a public fallback.
 */
export function kiloApiBearerFamily(token: string): 'legacy' | 'uts' {
  if (token.startsWith(PAT_PREFIX)) return 'uts';
  const head = token.slice(0, MAX_ENCODED_HEADER_LENGTH + 1);
  const headerEnd = head.indexOf('.');
  if (headerEnd === 0) return 'legacy';
  return utsProtectedHeader(headerEnd === -1 ? head : head.slice(0, headerEnd)) ? 'uts' : 'legacy';
}

/**
 * Whether verifying `token` warrants reading the feed token early: a compact UTS JWS within the
 * verifier's length bound whose unverified payload names no actor. A PAT, which reaches the PAT
 * path instead of a signed token, and a delegated token, which every route refuses, never start a
 * read. This answer only schedules work: verification ignores it and checks every claim itself.
 */
export function prewarmsFeedToken(token: string): boolean {
  if (token.length > MAX_AUTHORIZATION_LENGTH || token.startsWith(PAT_PREFIX)) return false;
  const segments = token.split('.');
  if (segments.length !== 3 || segments[1] === undefined) return false;
  const payload = decodeSegment(segments[1]);
  return typeof payload === 'object' && payload !== null && !('act' in payload);
}

/** A `kilo-api` user verifier: UTS issuer only, with the PAT port when this deployment holds one. */
export type KiloApiUserVerifier = Verifier<true>;

/**
 * One verifier per instance for `kilo-api` user routes: UTS issuer only, so an STS token on a user
 * route fails its issuer check. A PAT reaches `verifyPat`, which admits it only for a route whose
 * scope the owner registry marks PAT-eligible; without a lookup binding the verifier has no PAT
 * port and refuses every PAT with 401 `pat_not_accepted`.
 */
export function createKiloApiUserVerifier(transport: KiloApiUtsTransport): KiloApiUserVerifier {
  const pat = utsPatConfig(transport.patLookup, WEB_PAT_WORKLOAD, utsPatAcceptEnabled());
  return createVerifier({
    audience: KILO_API_AUDIENCE,
    environment: transport.environment,
    resourceMetadataUrl: `${transport.resource}${KILO_API_RESOURCE_METADATA_PATH}`,
    uts: {
      issuer: transport.issuer,
      jwks: transport.jwks,
      revocation: transport.revocation,
      bootstrap: transport.bootstrap,
      scopeRegistry: transport.scopeRegistry,
      ...(pat !== null && { pat }),
    },
  });
}

/**
 * Verifies a UTS bearer for one route. The route's own organization, when it names one, is the
 * one the token's `org` must equal; a personal route passes none. `clientAddress` is the address
 * the platform observed: a PAT needs it for its per-address lookup limit, and a request without
 * one refuses any PAT with 400 before a lookup.
 */
export function verifyKiloApiUtsBearer(
  verifier: KiloApiUserVerifier,
  authorization: string,
  route: KiloApiUtsRoute,
  waitUntil: WaitUntil,
  clientAddress: string | null
): Promise<VerifyResult> {
  return verifier.verify(
    authorization,
    {
      issuer: 'uts',
      scope: route.scope,
      ...(route.organizationId !== undefined && { org: route.organizationId }),
      ...(route.requiresSession === true && { requiresSession: true }),
    },
    { waitUntil, clientAddress }
  );
}

export type KiloApiUtsTransportConfig =
  | { status: 'configured'; transport: KiloApiUtsTransport }
  | { status: 'unconfigured'; reason: string };

/**
 * The `kilo-api` transport: the environment transport plus this app's resource, which is the one
 * origin UTS maps to `kilo-api` in that environment and must be this app's configured origin.
 */
export function kiloApiUtsTransport(
  config: UtsEnvironmentTransportConfig,
  appOrigin: string
): KiloApiUtsTransportConfig {
  if (config.status === 'unconfigured') return config;
  const { environment } = config.transport;
  const resource = resourceOriginOf(environment, KILO_API_AUDIENCE);
  if (resource === null || resource !== URL.parse(appOrigin)?.origin) {
    return {
      status: 'unconfigured',
      reason: `the app origin is not the ${KILO_API_AUDIENCE} resource of the ${environment} UTS`,
    };
  }
  if (!UTS_FEED_HTTPS_WORKLOADS[environment].includes('web')) {
    return {
      status: 'unconfigured',
      reason: 'the HTTPS UTS feed does not admit this Web workload',
    };
  }
  return { status: 'configured', transport: { ...config.transport, resource } };
}

export type KiloApiUserVerifierState =
  | {
      status: 'ready';
      verifier: KiloApiUserVerifier;
      issuer: string;
      resource: string;
      /** The transport's background feed-token read (`UtsEnvironmentTransport`). */
      prewarmFeedToken: (waitUntil: WaitUntil) => void;
    }
  | { status: 'unconfigured'; reason: string };

let state: KiloApiUserVerifierState | null = null;

/**
 * The instance's `kilo-api` user verifier, built once on first use so its key set and feed copy
 * serve every later request. An unconfigured transport stays unconfigured for the instance.
 */
export function kiloApiUserVerifier(): KiloApiUserVerifierState {
  if (state !== null) return state;
  const config = kiloApiUtsTransport(utsEnvironmentTransport(), APP_URL);
  if (config.status === 'unconfigured') {
    console.warn('kilo-api UTS verifier is not configured', { reason: config.reason });
    state = config;
    return state;
  }
  state = {
    status: 'ready',
    verifier: createKiloApiUserVerifier(config.transport),
    issuer: config.transport.issuer,
    resource: config.transport.resource,
    prewarmFeedToken: config.transport.prewarmFeedToken,
  };
  return state;
}
