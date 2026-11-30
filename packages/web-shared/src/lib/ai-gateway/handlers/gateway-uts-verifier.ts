import 'server-only';
import { waitUntil } from '@vercel/functions';
import { createVerifier, type Verifier, type WaitUntil } from '@kilocode/verify';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_FEED_HTTPS_WORKLOADS,
  resourceOriginOf,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { prewarmsFeedToken } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { KILO_API_RESOURCE_METADATA_PATH } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';

const SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
const scopeEntry = utsScopeEntry(SCOPE);

type GatewayVerifier = {
  verifier: Verifier<false>;
  prewarmFeedToken: (waitUntil: WaitUntil) => void;
};

function configureVerifier(): GatewayVerifier | null {
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return null;
  const transport = config.transport;
  const resource = resourceOriginOf(transport.environment, KILO_GATEWAY_AUDIENCE);
  if (!resource || !UTS_FEED_HTTPS_WORKLOADS[transport.environment].includes('ai-gateway')) {
    return null;
  }
  return {
    verifier: createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: transport.environment,
      resourceMetadataUrl: `${resource}${KILO_API_RESOURCE_METADATA_PATH}`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: transport.scopeRegistry,
      },
    }),
    prewarmFeedToken: transport.prewarmFeedToken,
  };
}

let state: GatewayVerifier | null | undefined;

export async function verifyGatewayUtsBearer(authorization: string, token: string) {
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
  if (prewarmsFeedToken(token)) state.prewarmFeedToken(waitUntil);
  const result = await state.verifier.verify(
    authorization,
    { issuer: 'uts', scope: SCOPE },
    { waitUntil }
  );
  if (!result.ok) {
    return {
      kind: 'refused',
      status: result.status,
      error: result.error ?? 'invalid_token',
      reason: result.reason,
      scope: result.body?.scope,
      retryAfter: result.headers['retry-after'],
    } as const;
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return { kind: 'refused', status: 401, error: 'invalid_token', reason: 'caller_kind' } as const;
  }
  const { actor, clientId, org, subject } = result.caller;
  const reason =
    actor !== null || result.claims.req !== undefined || 'bot_user' in result.claims
      ? 'non_user_grant'
      : !scopeEntry?.allowedClients.includes(clientId)
        ? 'client_not_allowed'
        : result.claims.exp - result.claims.iat > scopeEntry.maxLifetimeSeconds
          ? 'lifetime'
          : null;
  if (reason !== null) {
    return {
      kind: 'refused',
      status: 403,
      error: 'insufficient_scope',
      reason,
      scope: SCOPE,
    } as const;
  }
  if (org !== null) {
    return { kind: 'refused', status: 403, error: 'org_mismatch', reason: 'org_in_token' } as const;
  }
  return { kind: 'uts', subject } as const;
}
