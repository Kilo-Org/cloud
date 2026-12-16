import {
  UTS_ID_TOKEN_TYPE_URN,
  UTS_JWT_TOKEN_TYPE_URN,
  UTS_OIDC_MIN_TTL_SECONDS,
} from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import { matchOidcExtraClaims, matchOidcSubject } from './match';
import { fetchIssuerJwks } from './ssrf-jwks';
import { listActiveOidcPoliciesForBot, touchOidcPolicyLastUsed } from './store';
import { verifyExternalOidcJwt } from './verify-jwt';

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

export async function exchangeWorkloadOidcToken(params: {
  store: IdentityStore;
  utsIssuer: string;
  request: WorkloadOidcExchangeRequest;
  signInferenceToken: SignWorkloadInferenceToken;
  isServiceAccountActive?: (orgId: string, botUserId: string) => Promise<boolean>;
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

  // Extract unverified iss only to reject malformed tokens early and avoid JWKS fan-out to unrelated issuers.
  const parts = request.subjectToken.split('.');
  if (parts.length !== 3 || !parts[1]) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'Malformed external OIDC token',
    };
  }
  let unverifiedIssuer: string | null = null;
  try {
    const padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const decoded = JSON.parse(atob(padded)) as { iss?: unknown };
    if (typeof decoded.iss === 'string' && decoded.iss.length > 0) {
      unverifiedIssuer = new URL(decoded.iss).toString().replace(/\/+$/, '');
    }
  } catch {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'Malformed external OIDC token payload',
    };
  }
  if (!unverifiedIssuer) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'External OIDC token missing iss claim',
    };
  }

  const allPolicies = await listActiveOidcPoliciesForBot(store, request.serviceAccountId);
  const policies = allPolicies.filter(p => p.issuer === unverifiedIssuer).slice(0, 10);
  if (policies.length === 0) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'No active OIDC trust policies found for this service account and issuer',
    };
  }

  // Always verify strictly against each stored policy's trusted issuer URL.
  let matchedPolicy: (typeof policies)[number] | null = null;
  let issuerUnavailable = false;
  for (const policy of policies) {
    const expectedAudience = policy.audience ?? utsIssuer;
    let jwks;
    try {
      jwks = await fetchIssuerJwks(policy.issuer, { fetcher: fetchImpl });
    } catch {
      issuerUnavailable = true;
      continue;
    }

    let verified = await verifyExternalOidcJwt(request.subjectToken, jwks, {
      issuer: policy.issuer,
      audience: expectedAudience,
    });
    if (!verified) {
      // Retry once with cooldown-throttled forceRefresh in case the issuer rotated its JWKS.
      try {
        const refreshedJwks = await fetchIssuerJwks(policy.issuer, {
          fetcher: fetchImpl,
          forceRefresh: true,
        });
        verified = await verifyExternalOidcJwt(request.subjectToken, refreshedJwks, {
          issuer: policy.issuer,
          audience: expectedAudience,
        });
      } catch {
        // Do not convert a definitive token failure into 503 if forceRefresh fails.
      }
    }
    if (!verified) {
      continue;
    }

    if (!matchOidcSubject(policy.subjectPattern, verified.payload.sub)) {
      continue;
    }
    if (!matchOidcExtraClaims(policy.extraClaims, verified.payload)) {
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

  if (isServiceAccountActive) {
    const accountActive = await isServiceAccountActive(
      matchedPolicy.orgId,
      matchedPolicy.botUserId
    );
    if (!accountActive) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_grant',
        description: 'Service account is suspended or deleted',
      };
    }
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
