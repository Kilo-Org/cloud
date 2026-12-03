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
import { verifyGatewayUtsAccess, type GatewayChatContext } from './gateway-uts-access';
import { verifyRuntimeProxyAttestation } from '@kilocode/worker-utils/runtime-proxy-attestation';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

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

export type GatewayUtsBearerContext = GatewayChatContext & {
  bearer: string;
  proof: string | null;
};

export async function verifyGatewayUtsBearer(
  authorization: string,
  chat?: GatewayUtsBearerContext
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
      requestedOrganizationId: chat.requestedOrganizationId,
      allowBot: chat.allowBot,
      allowBotRuntime: chat.allowBotRuntime,
      allowCi: chat.allowCi,
      allowReleaseSmokeMessages: chat.allowReleaseSmokeMessages,
      watch: chat.watch,
      payer: chat.allowCi ? process.env.KILO_GATEWAY_CI_INFERENCE : undefined,
    },
    chat && process.env.KILO_GATEWAY_AUTOMATION_RUNTIME === 'on'
      ? {
          requestedOrganizationId: chat.requestedOrganizationId,
          attest: async (userId, authorizationId, resourceId) =>
            chat.proof !== null &&
            verifyRuntimeProxyAttestation({
              value: chat.proof,
              secret: await readNextAuthSecret(),
              audience: KILO_GATEWAY_AUDIENCE,
              userId,
              authorizationId,
              resourceId,
              bearer: chat.bearer,
            }),
        }
      : undefined
  );
}
