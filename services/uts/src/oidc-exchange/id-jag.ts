import { UTS_ID_JAG_JWT_TYPE, type UtsEnvironment } from '@kilocode/uts-contracts';
import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type { IdentityStore } from '../db/client';
import type { DpopCheck } from '../oauth/dpop';
import {
  type IsServiceAccountActive,
  type SignWorkloadInferenceToken,
  WORKLOAD_OIDC_ALLOWED_SCOPE,
  type WorkloadOidcMintError,
  type WorkloadOidcMintResult,
  mintForTrustPolicies,
  namesWorkloadInferenceTarget,
} from './endpoint';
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
  /** The request's DPoP proof, checked for `POST` at the token endpoint (src/oauth/dpop.ts). */
  dpop: DpopCheck;
}

/** The unverified `cnf` claim, read only to pick the refusal; the verified claims must agree. */
const UnverifiedCnfSchema = z.looseObject({ cnf: z.optional(z.unknown()) });
const JktCnfSchema = z.looseObject({ jkt: z.string() });

/** The claims the draft requires of an ID-JAG, checked after `jwtVerify` holds the signature. */
function idJagClaimsSchema(utsIssuer: string, clientId: string, jkt: string) {
  return z.looseObject({
    iss: z.string().min(1),
    sub: z.string().min(1),
    // The ID-JAG names UTS alone: an assertion also valid at another audience is refused.
    aud: z.union([z.literal(utsIssuer), z.tuple([z.literal(utsIssuer)])]),
    client_id: z.literal(clientId),
    cnf: z.looseObject({ jkt: z.literal(jkt) }),
    resource: z.union([z.string().min(1), z.array(z.string().min(1)).nonempty()]),
    scope: z.optional(z.string()),
    iat: z.number(),
    exp: z.number(),
    jti: z.string().min(1).max(256),
  });
}

function refusal(
  error: WorkloadOidcMintError['error'],
  description: string
): WorkloadOidcMintError {
  return { ok: false, status: 400, error, description };
}

export async function exchangeIdJagAssertion(params: {
  store: IdentityStore;
  utsIssuer: string;
  environment: UtsEnvironment;
  request: IdJagExchangeRequest;
  signInferenceToken: SignWorkloadInferenceToken;
  isServiceAccountActive: IsServiceAccountActive;
  fetchImpl?: typeof fetch;
}): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { store, utsIssuer, environment, request } = params;

  if (!request.clientId.startsWith('bot-sa-')) {
    return refusal('invalid_grant', 'client_id must be a managed service account ID');
  }
  if ((request.scope?.trim() || WORKLOAD_OIDC_ALLOWED_SCOPE) !== WORKLOAD_OIDC_ALLOWED_SCOPE) {
    return refusal(
      'invalid_scope',
      `ID-JAG tokens are restricted to ${WORKLOAD_OIDC_ALLOWED_SCOPE}`
    );
  }
  if (decodeUnverifiedJwtType(request.assertion) !== UTS_ID_JAG_JWT_TYPE) {
    return refusal('invalid_grant', `assertion must be an ID-JAG (typ ${UTS_ID_JAG_JWT_TYPE})`);
  }
  const unverifiedIssuer = decodeUnverifiedOidcIssuer(request.assertion);
  const unverified = UnverifiedCnfSchema.safeParse(decodeUnverifiedJwtPayload(request.assertion));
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
  if (request.dpop.status === 'invalid') {
    return refusal('invalid_dpop_proof', `the DPoP proof is invalid: ${request.dpop.reason}`);
  }
  const proofJkt = Buffer.from(request.dpop.proof.jkt).toString('base64url');
  if (cnf.data.jkt !== proofJkt) {
    return refusal('invalid_grant', 'the DPoP proof key does not match the ID-JAG cnf.jkt');
  }

  const claims = idJagClaimsSchema(utsIssuer, request.clientId, proofJkt);
  const policies = await listActiveOidcPoliciesForBot(store, request.clientId);
  return await mintForTrustPolicies({
    store,
    utsIssuer,
    token: request.assertion,
    serviceAccountId: request.clientId,
    // A policy pinned to another audience trusts the issuer's tokens for that audience only.
    policies: policies.filter(
      p => p.issuer === unverifiedIssuer && (p.audience ?? utsIssuer) === utsIssuer
    ),
    verify: { requireIat: true, typ: UTS_ID_JAG_JWT_TYPE },
    accepts: payload => {
      const parsed = claims.safeParse(payload);
      return (
        parsed.success &&
        (parsed.data.scope === undefined ||
          parsed.data.scope.split(' ').includes(WORKLOAD_OIDC_ALLOWED_SCOPE)) &&
        namesWorkloadInferenceTarget(
          typeof parsed.data.resource === 'string' ? [parsed.data.resource] : parsed.data.resource,
          environment
        )
      );
    },
    signInferenceToken: params.signInferenceToken,
    isServiceAccountActive: params.isServiceAccountActive,
    fetchImpl: params.fetchImpl,
  });
}
