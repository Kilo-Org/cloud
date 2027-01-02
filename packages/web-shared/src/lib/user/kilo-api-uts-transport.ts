import 'server-only';
import { STS_UTS_PAT_LOOKUP } from '@kilocode/sts-contracts';
import { createVerifier, type Verifier, type VerifyResult, type WaitUntil } from '@kilocode/verify';
import {
  KILO_API_AUDIENCE,
  resourceOriginOf,
  UTS_FEED_HTTPS_WORKLOADS,
  type PatLookupBinding,
} from '@kilocode/uts-contracts';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  KILO_API_RESOURCE_METADATA_PATH,
  type KiloApiUtsRoute,
  type KiloApiUtsTransport,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  utsEnvironmentTransport,
  type UtsEnvironmentTransportConfig,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { httpsPatLookup } from '@kilocode/web-shared/lib/user/uts-pat-lookup';
import { utsPatLookupPort } from '@kilocode/web-shared/lib/user/uts-pat-verification';

/**
 * The UTS verifier and its transport. The bearer-family classifier lives in
 * `kilo-api-bearer-family`, which loads none of this. `getUserFromAuth` imports this module only
 * once the mode admits UTS, so the default `legacy-only` mode never loads the verifier, the key
 * set code or the STS client.
 */

/** A UTS verifier for the Kilo API; it accepts PATs, so every call passes a client address. */
export type KiloApiUserVerifier = Verifier<true>;

/**
 * The bound PAT lookup for this deployment: the injected binding (tests), else the HTTPS lookup
 * at the issuer under the `web` workload's `uts:pats.lookup` STS scope. Development binds no
 * STS, so it has no lookup and PATs are refused as `pat_not_accepted`, as on the Gateway.
 */
function patLookupBinding(transport: KiloApiUtsTransport): PatLookupBinding | null {
  if (transport.patLookup !== undefined) return transport.patLookup;
  if (transport.environment === 'development') return null;
  const environment = transport.environment;
  return httpsPatLookup(transport.issuer, () => stsServiceToken(environment, STS_UTS_PAT_LOOKUP));
}

/**
 * One verifier per instance for `kilo-api` user routes: UTS issuer only, so an STS token on a user
 * route fails its issuer check. A route admits a PAT only by opting in (`allowPat`); the gate in
 * `server.ts` refuses the `pat` credential kind everywhere else.
 */
export function createKiloApiUserVerifier(transport: KiloApiUtsTransport): KiloApiUserVerifier {
  const patLookup = patLookupBinding(transport);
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
      ...(patLookup !== null && {
        pat: { workload: 'web', lookup: utsPatLookupPort(patLookup) },
      }),
    },
  }) as KiloApiUserVerifier;
}

/**
 * Verifies a UTS bearer for one route. The route's own organization, when it names one, is the
 * one the token's `org` must equal; a personal route passes none.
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
