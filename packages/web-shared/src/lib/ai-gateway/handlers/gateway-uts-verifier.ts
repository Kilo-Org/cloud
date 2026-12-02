import 'server-only';
import { waitUntil } from '@vercel/functions';
import { createVerifier, type Verifier } from '@kilocode/verify';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_FEED_HTTPS_WORKLOADS,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { KILO_API_RESOURCE_METADATA_PATH } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import {
  GATEWAY_PAT_WORKLOAD,
  utsPatAcceptEnabled,
  utsPatConfig,
} from '@kilocode/web-shared/lib/user/uts-pat-verification';
import { decideGatewayUtsAccess } from './gateway-uts-access';

const SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;

function configureVerifier(): Verifier<true> | null {
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return null;
  const transport = config.transport;
  const resource = resourceOriginOf(transport.environment, KILO_GATEWAY_AUDIENCE);
  if (!resource || !UTS_FEED_HTTPS_WORKLOADS[transport.environment].includes('ai-gateway')) {
    return null;
  }
  const pat = utsPatConfig(transport.patLookup, GATEWAY_PAT_WORKLOAD, utsPatAcceptEnabled());
  return createVerifier({
    audience: KILO_GATEWAY_AUDIENCE,
    environment: transport.environment,
    resourceMetadataUrl: `${resource}${KILO_API_RESOURCE_METADATA_PATH}`,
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

let state: Verifier<true> | null | undefined;

/**
 * The gateway's one inference credential, as a reviewed gateway JWT, a CI gateway token or a PAT of
 * the same scope. `clientAddress` is the address the platform observed: a PAT needs it for its
 * per-address lookup limit, and a request without one refuses any PAT with 400 before a lookup.
 */
export async function verifyGatewayUtsBearer(
  authorization: string,
  clientAddress: string | null,
  ci?: { requestedOrganizationId: string | null }
) {
  if (state === undefined) state = configureVerifier();
  if (state === null) {
    return {
      kind: 'refused',
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'verifier_unconfigured',
      retryAfter: '60',
    } as const;
  }
  // Only the transport's bootstrap/head/list reads need the STS credential. A verifier cache hit
  // must not touch the token client, even when its held feed credential is due for renewal.
  const result = await state.verify(
    authorization,
    { issuer: 'uts', scope: SCOPE },
    { waitUntil, clientAddress }
  );
  // A PAT is a long-lived credential the user manages: it carries no actor, no session and no
  // lifetime claim, so the client allow-list, lifetime bound and CI payer rule describe only a
  // signed grant. The same rule holds for it: this scope adds no organization, and the account check
  // that follows admits one only through the app's current effective membership.
  if (result.ok && result.credential === 'pat') {
    if (result.caller.kind !== 'pat') {
      return {
        kind: 'refused',
        status: 401,
        error: 'invalid_token',
        reason: 'caller_kind',
      } as const;
    }
    if (result.caller.org !== null) {
      return {
        kind: 'refused',
        status: 403,
        error: 'org_mismatch',
        reason: 'org_in_token',
      } as const;
    }
    return { kind: 'uts', subject: result.caller.subject } as const;
  }
  // Every other credential is the access policy's: one verifier call, one decision.
  return decideGatewayUtsAccess(
    result,
    ci && { ...ci, payer: process.env.KILO_GATEWAY_CI_INFERENCE }
  );
}
