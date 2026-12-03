import 'server-only';
import { waitUntil } from '@vercel/functions';
import { createVerifier, type Verifier } from '@kilocode/verify';
import {
  KILO_GATEWAY_AUDIENCE,
  UTS_FEED_HTTPS_WORKLOADS,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { KILO_API_RESOURCE_METADATA_PATH } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { utsEnvironmentTransport } from '@kilocode/web-shared/lib/user/uts-environment-transport';
import { verifyGatewayUtsAccess } from './gateway-uts-access';

function configureVerifier(): Verifier<false> | null {
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return null;
  const transport = config.transport;
  const resource = resourceOriginOf(transport.environment, KILO_GATEWAY_AUDIENCE);
  if (!resource || !UTS_FEED_HTTPS_WORKLOADS[transport.environment].includes('ai-gateway')) {
    return null;
  }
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
    },
  });
}

let state: Verifier<false> | null | undefined;

export async function verifyGatewayUtsBearer(
  authorization: string,
  chat?: {
    requestedOrganizationId: string | null;
    allowBot: boolean;
    allowBotRuntime: boolean;
    allowCi: boolean;
    watch?: boolean;
  }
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
  return verifyGatewayUtsAccess(
    authorization,
    state,
    { waitUntil },
    chat && {
      ...chat,
      payer: chat.allowCi ? process.env.KILO_GATEWAY_CI_INFERENCE : undefined,
    }
  );
}
