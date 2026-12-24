import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ID_JAG_JWT_TYPE,
  isServiceAccountUserId,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { DpopCheck } from '../oauth/dpop';
import { sha256 } from '../token/credentials';
import {
  type IsServiceAccountActive,
  type SignWorkloadInferenceToken,
  type WorkloadOidcMintError,
  type WorkloadOidcMintResult,
  defaultWorkloadScopeForResources,
  mintForTrustPolicies,
  namesWorkloadTarget,
  storeAccessOf,
  type WorkloadStoreAccessSource,
} from './endpoint';
import {
  WORKLOAD_OIDC_EXT_AUTH_SCOPES,
  type WorkloadExtAuthScope,
  isWorkloadExtAuthScope,
  parseOidcScopeClaim,
} from './scopes';
import { listActiveOidcPoliciesForBot } from './store';
import {
  decodeUnverifiedJwtPayload,
  decodeUnverifiedJwtType,
  decodeUnverifiedOidcIssuer,
} from './verify-jwt';

/**
 * Identity Assertion JWT Authorization Grant (ID-JAG,
 * draft-ietf-oauth-identity-assertion-authz-grant-06), redeemed at `/token` with the RFC 7523 JWT
 * bearer grant. An organization's enterprise IdP issues the ID-JAG for UTS (`aud` is the UTS
 * issuer) to the client `client_id`, a managed service account (`bot-sa-*`) of that organization.
 * The account's active OIDC trust policies for the IdP's issuer are the organization's trust
 * decision: the ID-JAG is verified under the issuer's JWKS and must match a policy's subject
 * pattern and extra claims, exactly as the workload exchange's subject token does. The grant mints
 * the account's AI gateway inference token for the `resource` the ID-JAG names, and no refresh
 * token.
 *
 * The service account has no client credential at UTS, so the ID-JAG must be sender-constrained
 * (sections 4.4 and 9.11 of the draft): it carries `cnf.jkt`, and the token request carries a
 * DPoP proof (RFC 9449) for `POST /token` under the key with that thumbprint. An ID-JAG without
 * `cnf` leaves the client unauthenticated (`invalid_client`); another confirmation method, or a
 * proof under another key, is refused.
 */

export interface IdJagExchangeRequest {
  assertion: string;
  clientId: string;
  scope?: string;
  /**
   * The RFC 8707 `resource` parameters of the token request: each must be a resource the ID-JAG
   * names. None leaves the ID-JAG's `resource` claim as the target.
   */
  resources: readonly string[];
  /** The request's DPoP proof, checked for `POST` at the token endpoint (src/oauth/dpop.ts). */
  dpop: DpopCheck;
}

const ResourceClaimSchema = z.union([z.string().min(1), z.array(z.string().min(1)).nonempty()]);

/** The unverified claims, read only to pick the refusal; the verified claims must agree. */
const UnverifiedClaimsSchema = z.looseObject({
  cnf: z.optional(z.unknown()),
  resource: z.optional(z.unknown()),
});
const JktCnfSchema = z.looseObject({ jkt: z.string() });

/** The `resource` claim as a list, or empty for a claim that is absent or malformed. */
function resourcesOfClaim(claim: unknown): readonly string[] {
  const parsed = ResourceClaimSchema.safeParse(claim);
  if (!parsed.success) return [];
  return typeof parsed.data === 'string' ? [parsed.data] : parsed.data;
}

/** The claims the draft requires of an ID-JAG, checked after `jwtVerify` holds the signature. */
function idJagClaimsSchema(utsIssuer: string, clientId: string, jkt: string) {
  return z.looseObject({
    iss: z.string().min(1),
    sub: z.string().min(1),
    // The ID-JAG names UTS alone: an assertion also valid at another audience is refused.
    aud: z.union([z.literal(utsIssuer), z.tuple([z.literal(utsIssuer)])]),
    client_id: z.literal(clientId),
    cnf: z.looseObject({ jkt: z.literal(jkt) }),
    resource: ResourceClaimSchema,
    scope: z.optional(z.union([z.string(), z.array(z.string())])),
    iat: z.number(),
    exp: z.number(),
    jti: z.string().min(1).max(256),
  });
}

/**
 * Maximum ID-JAG assertion lifetime (1 hour) so `uts.dpop_proofs` replay rows stay bounded even
 * if a trusted IdP emits far-future `exp` values.
 */
const MAX_ID_JAG_LIFETIME_SECONDS = 3600;
/** Replay retention margin past `exp`, matching `verify-jwt.ts` clock tolerance. */
const ID_JAG_REPLAY_CLOCK_MARGIN_SECONDS = 60;

function refusal(
  error: WorkloadOidcMintError['error'],
  description: string
): WorkloadOidcMintError {
  return { ok: false, status: 400, error, description };
}

export async function exchangeIdJagAssertion(
  params: WorkloadStoreAccessSource & {
    utsIssuer: string;
    environment: UtsEnvironment;
    request: IdJagExchangeRequest;
    signInferenceToken: SignWorkloadInferenceToken;
    isServiceAccountActive: IsServiceAccountActive;
    fetchImpl?: typeof fetch;
  }
): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { utsIssuer, environment, request } = params;

  if (!isServiceAccountUserId(request.clientId)) {
    return refusal('invalid_grant', 'client_id must be a managed service account ID');
  }
  const explicitScope = request.scope?.trim();
  let explicitValidatedScope: WorkloadExtAuthScope | null = null;
  if (explicitScope !== undefined && explicitScope !== '') {
    if (!isWorkloadExtAuthScope(explicitScope)) {
      return refusal(
        'invalid_scope',
        `ID-JAG tokens are restricted to ${WORKLOAD_OIDC_EXT_AUTH_SCOPES.join(', ')}`
      );
    }
    explicitValidatedScope = explicitScope;
  }
  if (decodeUnverifiedJwtType(request.assertion) !== UTS_ID_JAG_JWT_TYPE) {
    return refusal('invalid_grant', `assertion must be an ID-JAG (typ ${UTS_ID_JAG_JWT_TYPE})`);
  }
  const unverifiedIssuer = decodeUnverifiedOidcIssuer(request.assertion);
  const unverified = UnverifiedClaimsSchema.safeParse(
    decodeUnverifiedJwtPayload(request.assertion)
  );
  if (!unverifiedIssuer || !unverified.success) {
    return refusal('invalid_grant', 'Malformed ID-JAG or missing iss claim');
  }
  if (unverified.data.cnf === undefined) {
    return {
      ok: false,
      status: 401,
      error: 'invalid_client',
      description: 'the ID-JAG carries no cnf claim and the client is not authenticated',
    };
  }
  const cnf = JktCnfSchema.safeParse(unverified.data.cnf);
  if (!cnf.success) {
    return refusal('invalid_grant', 'the ID-JAG cnf method is not supported; use cnf.jkt');
  }
  if (request.dpop.status === 'missing') {
    return refusal('invalid_dpop_proof', 'a DPoP proof is required for an ID-JAG with cnf.jkt');
  }
  if (request.dpop.status !== 'valid') {
    return refusal('invalid_dpop_proof', `the DPoP proof is invalid: ${request.dpop.reason}`);
  }
  const proofJkt = Buffer.from(request.dpop.proof.jkt).toString('base64url');
  if (cnf.data.jkt !== proofJkt) {
    return refusal('invalid_grant', 'the DPoP proof key does not match the ID-JAG cnf.jkt');
  }
  const unverifiedResources = resourcesOfClaim(unverified.data.resource);
  if (request.resources.some(resource => !unverifiedResources.includes(resource))) {
    return refusal('invalid_target', 'resource must be a resource the ID-JAG names');
  }
  if (
    request.resources.length > 0 &&
    defaultWorkloadScopeForResources(request.resources, environment) === null
  ) {
    return refusal('invalid_target', 'resource must name an allowed AI gateway or MCP target');
  }
  const inferredScope: WorkloadExtAuthScope =
    explicitValidatedScope ??
    defaultWorkloadScopeForResources(
      request.resources.length > 0 ? request.resources : unverifiedResources,
      environment
    ) ??
    KILO_GATEWAY_INFERENCE_SCOPE;
  if (
    request.resources.length > 0 &&
    !namesWorkloadTarget(inferredScope, request.resources, environment)
  ) {
    return refusal('invalid_target', `resource does not match requested scope ${inferredScope}`);
  }

  const claims = idJagClaimsSchema(utsIssuer, request.clientId, proofJkt);
  const { proof } = request.dpop;
  const access = storeAccessOf(params);
  const policies = await access(store => listActiveOidcPoliciesForBot(store, request.clientId));
  return await mintForTrustPolicies({
    withStore: access,
    utsIssuer,
    environment,
    grantType: 'jwt_bearer',
    token: request.assertion,
    serviceAccountId: request.clientId,
    // A policy pinned to another audience trusts the issuer's tokens for that audience only.
    policies: policies.filter(
      p => p.issuer === unverifiedIssuer && (p.audience ?? utsIssuer) === utsIssuer
    ),
    verify: { requireIat: true, typ: UTS_ID_JAG_JWT_TYPE },
    accepts: payload => {
      const parsed = claims.safeParse(payload);
      if (!parsed.success) return false;
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (
        parsed.data.exp <= parsed.data.iat ||
        parsed.data.exp - parsed.data.iat > MAX_ID_JAG_LIFETIME_SECONDS ||
        parsed.data.exp >
          nowSeconds + MAX_ID_JAG_LIFETIME_SECONDS + ID_JAG_REPLAY_CLOCK_MARGIN_SECONDS
      ) {
        return false;
      }
      const named = resourcesOfClaim(parsed.data.resource);
      const grantedScopes = parseOidcScopeClaim(parsed.data.scope);
      const scopeExplicitlyAuthorized =
        inferredScope === KILO_GATEWAY_INFERENCE_SCOPE
          ? parsed.data.scope === undefined || grantedScopes.includes(inferredScope)
          : parsed.data.scope !== undefined && grantedScopes.includes(inferredScope);
      return (
        scopeExplicitlyAuthorized &&
        namesWorkloadTarget(inferredScope, named, environment) &&
        request.resources.every(resource => named.includes(resource))
      );
    },
    // RFC 7523 §3 / ID-JAG draft §4.4: consume the ID-JAG's `jti` single-use under a
    // domain-separated issuer key so a stolen assertion cannot be replayed with a fresh DPoP proof.
    assertionReplay: async verified => {
      const parsed = claims.parse(verified);
      const [jkt, jtiDigest] = await Promise.all([
        sha256(`id_jag:${parsed.iss}`),
        sha256(parsed.jti),
      ]);
      return {
        jkt,
        jti: Buffer.from(jtiDigest).toString('hex'),
        expiresAt: new Date((Math.ceil(parsed.exp) + ID_JAG_REPLAY_CLOCK_MARGIN_SECONDS) * 1000),
      };
    },
    targetScope: inferredScope,
    dpopProof: proof,
    signInferenceToken: params.signInferenceToken,
    isServiceAccountActive: params.isServiceAccountActive,
    fetchImpl: params.fetchImpl,
  });
}
