import {
  UTS_ID_TOKEN_TYPE_URN,
  UTS_JWT_TOKEN_TYPE_URN,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import { matchOidcExtraClaims, matchOidcSubject } from './match';
import { fetchIssuerJwks } from './ssrf-jwks';
import { listActiveOidcPoliciesForBot, touchOidcPolicyLastUsed } from './store';
import { decodeUnverifiedOidcIssuer, verifyExternalOidcJwtDetailed } from './verify-jwt';

export const WORKLOAD_OIDC_ALLOWED_SCOPE = 'kilo-gateway:inference';
export const WORKLOAD_OIDC_AUDIENCE = 'kilo-gateway';
export const WORKLOAD_OIDC_GATEWAY_MAX_TTL_SECONDS = 600;

export interface WorkloadOidcExchangeRequest {
  subjectToken: string;
  subjectTokenType: string;
  serviceAccountId: string;
  scope?: string;
  expiresIn?: number;
}

export interface WorkloadOidcMintResult {
  ok: true;
  accessToken: string;
  expiresIn: number;
  scope: string;
  orgId: string;
  botUserId: string;
  policyId: string;
}

export interface WorkloadOidcMintError {
  ok: false;
  status: number;
  error: 'invalid_request' | 'invalid_grant' | 'invalid_scope' | 'temporarily_unavailable';
  description: string;
}

export type SignWorkloadInferenceToken = (claims: {
  sub: string;
  org: string;
  aud: string;
  scope: string;
  expiresInSeconds: number;
}) => Promise<string>;

export type ServiceAccountActiveStatus = 'active' | 'inactive' | 'unavailable';

export async function exchangeWorkloadOidcToken(params: {
  store: IdentityStore;
  utsIssuer: string;
  request: WorkloadOidcExchangeRequest;
  signInferenceToken: SignWorkloadInferenceToken;
  isServiceAccountActive: (orgId: string, botUserId: string) => Promise<ServiceAccountActiveStatus>;
  fetchImpl?: typeof fetch;
}): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { store, utsIssuer, request, signInferenceToken, isServiceAccountActive, fetchImpl } =
    params;

  if (
    request.subjectTokenType !== UTS_ID_TOKEN_TYPE_URN &&
    request.subjectTokenType !== UTS_JWT_TOKEN_TYPE_URN
  ) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      description: 'Unsupported subject_token_type for workload OIDC exchange',
    };
  }

  if (!request.serviceAccountId.startsWith('bot-sa-')) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      description: 'service_account_id must be a managed service account ID',
    };
  }

  const requestedScope = request.scope?.trim() || WORKLOAD_OIDC_ALLOWED_SCOPE;
  if (requestedScope !== WORKLOAD_OIDC_ALLOWED_SCOPE) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_scope',
      description: `Workload OIDC tokens are restricted to ${WORKLOAD_OIDC_ALLOWED_SCOPE}`,
    };
  }

  // Extract unverified iss via UTF-8-safe jose decodeJwt to reject malformed tokens early
  // and avoid JWKS fan-out to unrelated issuers.
  const unverifiedIssuer = decodeUnverifiedOidcIssuer(request.subjectToken);
  if (!unverifiedIssuer) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'Malformed external OIDC token or missing iss claim',
    };
  }

  const allPolicies = await listActiveOidcPoliciesForBot(store, request.serviceAccountId);
  const policies = allPolicies.filter(p => p.issuer === unverifiedIssuer);
  const firstPolicy = policies[0];
  if (!firstPolicy) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'No active OIDC trust policies found for this service account and issuer',
    };
  }

  // Start the active service-account check in parallel with JWKS fetch & JWT verification once
  // the request names a bot-sa- ID with at least one active policy for this issuer. Its outcome
  // is ignored on failed JWT paths and its rejection is always caught so no oracle or unhandled
  // rejection is possible.
  const speculativeOrgId = firstPolicy.orgId;
  const speculativeActiveCheck: Promise<ServiceAccountActiveStatus> = Promise.resolve()
    .then(() => isServiceAccountActive(speculativeOrgId, request.serviceAccountId))
    .catch(() => 'unavailable' as const);

  // Always verify strictly against each stored policy's trusted issuer URL.
  let matchedPolicy: (typeof policies)[number] | null = null;
  let issuerUnavailable = false;
  let refreshedThisRequest = false;
  const requireIat = request.subjectTokenType === UTS_ID_TOKEN_TYPE_URN;
  for (const policy of policies) {
    const expectedAudience = policy.audience ?? utsIssuer;
    let jwks;
    try {
      jwks = await fetchIssuerJwks(policy.issuer, { fetcher: fetchImpl });
    } catch {
      issuerUnavailable = true;
      continue;
    }

    let outcome = await verifyExternalOidcJwtDetailed(request.subjectToken, jwks, {
      issuer: policy.issuer,
      audience: expectedAudience,
      requireIat,
    });
    if (!outcome.ok && outcome.refreshable && !refreshedThisRequest) {
      // Retry at most once per request with cooldown-throttled forceRefresh ONLY when jose
      // reports a key mismatch or signature verification failure (possible JWKS rotation).
      refreshedThisRequest = true;
      try {
        const refreshedJwks = await fetchIssuerJwks(policy.issuer, {
          fetcher: fetchImpl,
          forceRefresh: true,
        });
        outcome = await verifyExternalOidcJwtDetailed(request.subjectToken, refreshedJwks, {
          issuer: policy.issuer,
          audience: expectedAudience,
          requireIat,
        });
      } catch {
        // Do not convert a definitive token failure into 503 if forceRefresh fails.
      }
    }
    if (!outcome.ok) {
      continue;
    }

    if (!matchOidcSubject(policy.subjectPattern, outcome.jwt.payload.sub)) {
      continue;
    }
    if (!matchOidcExtraClaims(policy.extraClaims, outcome.jwt.payload)) {
      continue;
    }

    matchedPolicy = policy;
    break;
  }

  if (!matchedPolicy) {
    if (issuerUnavailable) {
      return {
        ok: false,
        status: 503,
        error: 'temporarily_unavailable',
        description: 'OIDC issuer JWKS temporarily unavailable',
      };
    }
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'External OIDC token did not match any active trust policy',
    };
  }

  const requestedTtl =
    typeof request.expiresIn === 'number' && Number.isFinite(request.expiresIn)
      ? Math.floor(request.expiresIn)
      : matchedPolicy.maxTtlSeconds;
  const ttl = Math.min(
    WORKLOAD_OIDC_GATEWAY_MAX_TTL_SECONDS,
    matchedPolicy.maxTtlSeconds,
    Math.max(UTS_OIDC_MIN_TTL_SECONDS, requestedTtl)
  );

  const accountStatus =
    matchedPolicy.orgId === speculativeOrgId
      ? await speculativeActiveCheck
      : await Promise.resolve()
          .then(() => isServiceAccountActive(matchedPolicy.orgId, matchedPolicy.botUserId))
          .catch(() => 'unavailable' as const);
  if (accountStatus === 'unavailable') {
    return {
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: 'Unable to verify service account status',
    };
  }
  if (accountStatus !== 'active') {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'Service account is suspended or deleted',
    };
  }

  const stillActive = await touchOidcPolicyLastUsed(store, matchedPolicy.id);
  if (!stillActive) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'OIDC trust policy is no longer active',
    };
  }

  const accessToken = await signInferenceToken({
    sub: matchedPolicy.botUserId,
    org: matchedPolicy.orgId,
    aud: WORKLOAD_OIDC_AUDIENCE,
    scope: WORKLOAD_OIDC_ALLOWED_SCOPE,
    expiresInSeconds: ttl,
  });

  return {
    ok: true,
    accessToken,
    expiresIn: ttl,
    scope: WORKLOAD_OIDC_ALLOWED_SCOPE,
    orgId: matchedPolicy.orgId,
    botUserId: matchedPolicy.botUserId,
    policyId: matchedPolicy.id,
  };
}
