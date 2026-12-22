import {
  UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER,
  UTS_CLIENT_AUTHENTICATION_JWT_TYPE,
  UTS_ID_JAG_JWT_TYPE,
  isServiceAccountUserId,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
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
  storeAccessOf,
  type WorkloadStoreAccessSource,
} from './endpoint';
import { isAllowedOidcHttpsUrl } from './ssrf-jwks';
import { listActiveOidcPoliciesForBot } from './store';
import {
  OIDC_JWT_CLOCK_SKEW_SECONDS,
  decodeUnverifiedJwtPayload,
  decodeUnverifiedJwtType,
  decodeUnverifiedOidcIssuer,
} from './verify-jwt';

/** Maximum lifetime of a `private_key_jwt` client assertion (5 minutes). */
const MAX_CLIENT_ASSERTION_LIFETIME_SECONDS = 300;
/**
 * Replay-ledger retention past `exp`: shared clock tolerance plus 5 s for the every-minute
 * `dpop_proofs` prune, so a row never expires while the assertion is still verifiable.
 */
const ASSERTION_REPLAY_CLOCK_MARGIN_SECONDS = OIDC_JWT_CLOCK_SKEW_SECONDS + 5;

/**
 * OAuth 2.0 Client Credentials grant authenticated with a `private_key_jwt` assertion (RFC 6749
 * §4.4, RFC 7523, RFC 10070), in an IdP-federated profile: the assertion's `iss` is the HTTPS OIDC
 * issuer of a trust policy, not the client. A generic RFC 7523 or MCP SEP-1046 client signs
 * `iss = sub = client_id` with its own key, which UTS cannot verify, so discovery does not list
 * the grant.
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

function clientAssertionLifetimeRefusal(
  claims: { iat: number; exp: number },
  nowSeconds: number
): WorkloadOidcMintError | null {
  if (claims.iat > nowSeconds + OIDC_JWT_CLOCK_SKEW_SECONDS) {
    return refusal(
      401,
      'invalid_client',
      'client_assertion iat must not be in the future beyond clock skew'
    );
  }
  if (
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > MAX_CLIENT_ASSERTION_LIFETIME_SECONDS ||
    claims.exp > nowSeconds + MAX_CLIENT_ASSERTION_LIFETIME_SECONDS + OIDC_JWT_CLOCK_SKEW_SECONDS
  ) {
    return refusal(
      401,
      'invalid_client',
      `client_assertion lifetime must not exceed ${MAX_CLIENT_ASSERTION_LIFETIME_SECONDS} seconds`
    );
  }
  return null;
}

export async function exchangeClientCredentialsAssertion(
  params: WorkloadStoreAccessSource & {
    utsIssuer: string;
    environment: UtsEnvironment;
    request: ClientCredentialsRequest;
    signInferenceToken: SignWorkloadInferenceToken;
    isServiceAccountActive: IsServiceAccountActive;
    fetchImpl?: typeof fetch;
  }
): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { utsIssuer, environment, request } = params;

  if (request.clientAssertionType !== UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER) {
    return refusal(
      400,
      'invalid_request',
      `client_assertion_type must be ${UTS_CLIENT_ASSERTION_TYPE_JWT_BEARER}`
    );
  }
  const unverifiedTyp = decodeUnverifiedJwtType(request.clientAssertion);
  if (unverifiedTyp === UTS_ID_JAG_JWT_TYPE) {
    return refusal(
      400,
      'invalid_grant',
      'an ID-JAG is redeemed with the JWT bearer grant, not client_credentials'
    );
  }
  if (unverifiedTyp !== UTS_CLIENT_AUTHENTICATION_JWT_TYPE) {
    return refusal(
      401,
      'invalid_client',
      `client_assertion typ must be ${UTS_CLIENT_AUTHENTICATION_JWT_TYPE} (RFC 10070)`
    );
  }

  const unverifiedPayload = decodeUnverifiedJwtPayload(request.clientAssertion);
  if (
    typeof unverifiedPayload?.iss === 'string' &&
    unverifiedPayload.iss !== '' &&
    !isAllowedOidcHttpsUrl(unverifiedPayload.iss)
  ) {
    return refusal(
      401,
      'invalid_client',
      'client_credentials requires client_assertion iss to be the HTTPS OIDC issuer URL of an OIDC trust policy; self-issued client assertions are not supported'
    );
  }
  const unverifiedIssuer = decodeUnverifiedOidcIssuer(request.clientAssertion);
  const unverified = UnverifiedClientAssertionSchema.safeParse(unverifiedPayload);
  if (!unverifiedIssuer || !unverified.success) {
    return refusal(401, 'invalid_client', 'Malformed client_assertion or missing required claims');
  }

  // RFC 7523 §3: `sub` must identify the client itself (`bot-sa-*`); when `client_id` is also sent
  // in the form body, both must name the exact same managed service account.
  const serviceAccountId = request.clientId?.trim() || unverified.data.sub;
  if (!isServiceAccountUserId(serviceAccountId)) {
    return refusal(401, 'invalid_client', 'client_id must be a managed service account ID');
  }
  if (unverified.data.sub !== serviceAccountId) {
    return refusal(401, 'invalid_client', 'client_assertion sub must equal client_id');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const unverifiedLifetimeRefusal = clientAssertionLifetimeRefusal(unverified.data, nowSeconds);
  if (unverifiedLifetimeRefusal) return unverifiedLifetimeRefusal;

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
  const access = storeAccessOf(params);
  const policies = await access(store => listActiveOidcPoliciesForBot(store, serviceAccountId));
  return await mintForTrustPolicies({
    withStore: access,
    utsIssuer,
    environment,
    grantType: 'client_credentials',
    token: request.clientAssertion,
    serviceAccountId,
    policies: policies.filter(
      p => p.issuer === unverifiedIssuer && (p.audience ?? utsIssuer) === utsIssuer
    ),
    verify: { requireIat: true, typ: UTS_CLIENT_AUTHENTICATION_JWT_TYPE },
    accepts: payload => {
      const parsed = claimsSchema.safeParse(payload);
      if (!parsed.success) return false;
      if (parsed.data.sub !== serviceAccountId) return false;
      const verifiedNow = Math.floor(Date.now() / 1000);
      if (clientAssertionLifetimeRefusal(parsed.data, verifiedNow)) return false;
      if (parsed.data.jti !== unverified.data.jti) return false;
      return true;
    },
    // Key replay strictly on verified `iss` + SHA-256 hex of verified `jti` (always 64 chars,
    // satisfying `dpop_proofs_jti_check` 16..128) and retain past `exp + clockTolerance`.
    assertionReplay: async verified => {
      const parsed = claimsSchema.parse(verified);
      const [jkt, jtiDigest] = await Promise.all([
        sha256(`client_assertion:${parsed.iss}`),
        sha256(parsed.jti),
      ]);
      return {
        jkt,
        jti: Buffer.from(jtiDigest).toString('hex'),
        expiresAt: new Date((Math.ceil(parsed.exp) + ASSERTION_REPLAY_CLOCK_MARGIN_SECONDS) * 1000),
      };
    },
    authFailure: { status: 401, error: 'invalid_client' },
    targetScope,
    signInferenceToken: params.signInferenceToken,
    isServiceAccountActive: params.isServiceAccountActive,
    fetchImpl: params.fetchImpl,
  });
}
