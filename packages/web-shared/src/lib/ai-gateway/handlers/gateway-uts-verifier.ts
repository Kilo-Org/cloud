import 'server-only';
import { waitUntil } from '@vercel/functions';
import {
  LOCAL_STS_ISSUER,
  STS_UTS_BOT_KEY_LOOKUP,
  STS_UTS_PAT_LOOKUP,
} from '@kilocode/sts-contracts';
import { createVerifier, type Verifier } from '@kilocode/verify';
import {
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_PROFILE_READ_SCOPE,
} from '@kilocode/uts-contracts';
import { KILO_API_RESOURCE_METADATA_PATH } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { gatewayUtsDeployment } from '@kilocode/web-shared/lib/ai-gateway/gateway-uts-deployment';
import { localStsIssuerOf } from '@kilocode/web-shared/lib/sts-deployment';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { httpsBotKeyLookup, httpsPatLookup } from '@kilocode/web-shared/lib/user/uts-pat-lookup';
import {
  utsBotKeyLookupPort,
  utsPatLookupPort,
} from '@kilocode/web-shared/lib/user/uts-pat-verification';
import {
  decideGatewayProfileUtsAccess,
  decideGatewayUtsAccess,
  gatewayUtsRequest,
  type GatewayChatContext,
} from './gateway-uts-access';
import { verifyRuntimeProxyAttestation } from '@kilocode/worker-utils/runtime-proxy-attestation';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';

function configureVerifier(): Verifier<true> | null {
  const deployment = gatewayUtsDeployment();
  if (deployment === null) return null;
  const { resource, transport } = deployment;
  const { environment, issuer } = transport;
  // Development binds no STS, so it has no PAT lookup port; every other environment accepts a PAT.
  const pat =
    environment !== 'development'
      ? {
          workload: 'ai-gateway',
          lookup: utsPatLookupPort(
            httpsPatLookup(issuer, () => stsServiceToken(environment, STS_UTS_PAT_LOOKUP))
          ),
        }
      : null;
  // An org bot key is a first-party operator credential: UTS grants no other workload its
  // lookup. A local run reads the same route through its loopback STS stand-in, so keys minted by
  // the local UTS are accepted instead of refused as `bot_key_not_accepted`.
  //
  // A local run mints from `sts-local`'s issuer only: `LOCAL_STS_ISSUER` when STS_URL is unset or
  // empty, otherwise the same issuer `localStsIssuer()` admits. An unset value must not become the
  // empty string (a relative `/v1/token`), and another loopback port or a hosted STS is refused
  // rather than presenting a token no local receiver verifies.
  let botKeyToken: (request: Parameters<typeof stsServiceToken>[1]) => Promise<string>;
  if (environment === 'development') {
    const configured = process.env.STS_URL;
    const botKeyIssuer =
      configured === undefined || configured === ''
        ? LOCAL_STS_ISSUER
        : localStsIssuerOf(configured);
    if (botKeyIssuer === null) return null;
    botKeyToken = request => stsServiceTokenFrom(botKeyIssuer, request);
  } else {
    botKeyToken = request => stsServiceToken(environment, request);
  }
  const botKeys = {
    lookup: utsBotKeyLookupPort(
      httpsBotKeyLookup(issuer, () => botKeyToken(STS_UTS_BOT_KEY_LOOKUP))
    ),
  };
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
      botKeys,
    },
  });
}

let state: Verifier<true> | null | undefined;

/** Test seam: forget the isolate's verifier so the next call re-reads the mocked transport. */
export function __resetGatewayUtsVerifierForTests(): void {
  state = undefined;
}

export type GatewayUtsBearerContext = GatewayChatContext & {
  bearer: string;
  proof: string | null;
};

export async function verifyGatewayUtsBearer(
  authorization: string,
  clientAddress: string | null,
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
  const { scope, inspection } = gatewayUtsRequest(authorization, chat);
  const result = await state.verify(
    authorization,
    { issuer: 'uts', scope },
    { waitUntil, clientAddress },
    inspection ?? undefined
  );
  // A PAT is a long-lived credential the user manages: it carries no actor, no session and no
  // lifetime claim, so the client allow-list and lifetime bound describe only a signed grant. The
  // same rule holds for it: this scope adds no organization, and the account check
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
    return {
      kind: 'uts',
      subject: result.caller.subject,
      // A PAT is the person's own inference credential: it binds no organization, so the request
      // selects its payer, and an organization with a live SSO policy answers for it. A personal
      // PAT keeps working against a non-SSO organization and a personal payer; an SSO-required
      // organization refuses it until the person signs in with SSO or uses an org bot key.
      interactiveSso: { amr: undefined },
    } as const;
  }
  // Every other credential is the access policy's: one verifier call, one decision.
  return decideGatewayUtsAccess(
    result,
    scope,
    chat,
    chat && chat.allowBotRuntime !== false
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

export async function verifyGatewayProfileUtsBearer(
  authorization: string,
  clientAddress: string | null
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
  const result = await state.verify(
    authorization,
    { issuer: 'uts', scope: KILO_GATEWAY_PROFILE_READ_SCOPE },
    { waitUntil, clientAddress }
  );
  return decideGatewayProfileUtsAccess(result);
}
