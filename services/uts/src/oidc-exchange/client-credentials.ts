import {
  UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
  UTS_ID_JAG_JWT_TYPE,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';
import { sha256 } from '../token/credentials';
import {
  type IsServiceAccountActive,
  type SignWorkloadInferenceToken,
  WORKLOAD_OIDC_EXT_AUTH_SCOPES,
  type WorkloadOidcMintError,
  type WorkloadOidcMintResult,
  defaultWorkloadScopeForResources,
  isWorkloadExtAuthScope,
  mintForTrustPolicies,
  namesWorkloadTarget,
} from './endpoint';
import { listActiveOidcPoliciesForBot } from './store';
import {
  decodeUnverifiedJwtPayload,
  decodeUnverifiedJwtType,
  decodeUnverifiedOidcIssuer,
} from './verify-jwt';

/** Maximum lifetime of a `private_key_jwt` client assertion (5 minutes). */
const MAX_CLIENT_ASSERTION_LIFETIME_SECONDS = 300;

/**
 * OAuth 2.0 Client Credentials grant authenticated with a `private_key_jwt` assertion (RFC 6749
 * §4.4, RFC 7523, RFC 10070, MCP `io.modelcontextprotocol/oauth-client-credentials` / SEP-1046).
 *
 * Managed service accounts (`bot-sa-*`) authenticate without shared client secrets by presenting a
 * signed JWT assertion verified against their organization's active OIDC trust policies:
 * - `client_assertion_type` must be `urn:ietf:params:oauth:client-assertion-type:jwt-bearer`;
 * - `aud` must equal the UTS issuer URL alone (never the token endpoint URL, per RFC 10070);
 * - `jti` is required and consumed once so a captured assertion cannot be replayed;
 * - `iat` is required and `exp - iat <= 300`;
 * - `typ` must not be `oauth-id-jag+jwt` (ID-JAGs are redeemed only with the JWT bearer grant).
 */
export interface ClientCredentialsRequest {
  clientId?: string;
  clientAssertionType: string;
  clientAssertion: string;
  scope?: string;
  resources: readonly string[];
}

const UnverifiedClientAssertionSchema = z.looseObject({
  iss: z.string().min(1),
  sub: z.string().min(1),
  jti: z.string().min(1).max(256),
  iat: z.number(),
  exp: z.number(),
});

function clientAssertionClaimsSchema(utsIssuer: string) {
  return z.looseObject({
    iss: z.string().min(1),
    sub: z.string().min(1),
    // RFC 10070: strict single-issuer audience — never the token endpoint URL or multi-audience.
    aud: z.union([z.literal(utsIssuer), z.tuple([z.literal(utsIssuer)])]),
    jti: z.string().min(1).max(256),
    iat: z.number(),
    exp: z.number(),
  });
}

function refusal(
  status: number,
  error: WorkloadOidcMintError['error'],
  description: string
): WorkloadOidcMintError {
  return { ok: false, status, error, description };
}

export async function exchangeClientCredentialsAssertion(params: {
  store: IdentityStore;
  utsIssuer: string;
  environment: UtsEnvironment;
  request: ClientCredentialsRequest;
  signInferenceToken: SignWorkloadInferenceToken;
  isServiceAccountActive: IsServiceAccountActive;
  fetchImpl?: typeof fetch;
}): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { store, utsIssuer, environment, request } = params;

  if (request.clientAssertionType !== UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER) {
    return refusal(
      400,
      'invalid_request',
      `client_assertion_type must be ${UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER}`
    );
  }
  if (decodeUnverifiedJwtType(request.clientAssertion) === UTS_ID_JAG_JWT_TYPE) {
    return refusal(
      400,
      'invalid_grant',
      'an ID-JAG is redeemed with the JWT bearer grant, not client_credentials'
    );
  }

  const unverifiedIssuer = decodeUnverifiedOidcIssuer(request.clientAssertion);
  const unverified = UnverifiedClientAssertionSchema.safeParse(
    decodeUnverifiedJwtPayload(request.clientAssertion)
  );
  if (!unverifiedIssuer || !unverified.success) {
    return refusal(401, 'invalid_client', 'Malformed client_assertion or missing required claims');
  }

  // Managed service account ID comes from `client_id` if present, otherwise `sub`.
  const serviceAccountId = request.clientId?.trim() || unverified.data.sub;
  if (!serviceAccountId.startsWith('bot-sa-')) {
    return refusal(401, 'invalid_client', 'client_id must be a managed service account ID');
  }
  if (
    unverified.data.exp <= unverified.data.iat ||
    unverified.data.exp - unverified.data.iat > MAX_CLIENT_ASSERTION_LIFETIME_SECONDS
  ) {
    return refusal(
      401,
      'invalid_client',
      `client_assertion lifetime must not exceed ${MAX_CLIENT_ASSERTION_LIFETIME_SECONDS} seconds`
    );
  }

  const explicitScope = request.scope?.trim();
  const targetScope =
    explicitScope !== undefined && explicitScope !== ''
      ? isWorkloadExtAuthScope(explicitScope)
        ? explicitScope
        : null
      : defaultWorkloadScopeForResources(request.resources, environment);
  if (explicitScope !== undefined && explicitScope !== '' && targetScope === null) {
    return refusal(
      400,
      'invalid_scope',
      `client_credentials tokens are restricted to ${WORKLOAD_OIDC_EXT_AUTH_SCOPES.join(', ')}`
    );
  }
  if (targetScope === null) {
    return refusal(400, 'invalid_target', 'resource must name an allowed AI gateway or MCP target');
  }
  if (
    request.resources.length > 0 &&
    !namesWorkloadTarget(targetScope, request.resources, environment)
  ) {
    return refusal(400, 'invalid_target', `resource does not match requested scope ${targetScope}`);
  }

  const claimsSchema = clientAssertionClaimsSchema(utsIssuer);
  const policies = await listActiveOidcPoliciesForBot(store, serviceAccountId);
  const replayKey = await sha256(`client_assertion:${serviceAccountId}:${unverifiedIssuer}`);
  return await mintForTrustPolicies({
    store,
    utsIssuer,
    token: request.clientAssertion,
    serviceAccountId,
    policies: policies.filter(
      p => p.issuer === unverifiedIssuer && (p.audience ?? utsIssuer) === utsIssuer
    ),
    verify: { requireIat: true },
    accepts: payload => {
      const parsed = claimsSchema.safeParse(payload);
      if (!parsed.success) return false;
      if (parsed.data.exp <= parsed.data.iat) return false;
      if (parsed.data.exp - parsed.data.iat > MAX_CLIENT_ASSERTION_LIFETIME_SECONDS) return false;
      if (parsed.data.jti !== unverified.data.jti) return false;
      return true;
    },
    assertionReplay: {
      jkt: replayKey,
      jti: unverified.data.jti,
      iat: Math.floor(unverified.data.iat),
    },
    targetScope,
    signInferenceToken: params.signInferenceToken,
    isServiceAccountActive: params.isServiceAccountActive,
    fetchImpl: params.fetchImpl,
  });
}
