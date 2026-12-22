import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  UTS_CLIENT_AUTHENTICATION_JWT_TYPE,
  UTS_ID_JAG_JWT_TYPE,
  UTS_GRANT_TYPES,
  UTS_ID_TOKEN_TYPE_URN,
  UTS_JWT_TOKEN_TYPE_URN,
  UTS_OIDC_MIN_TTL_SECONDS,
  audienceOfScope,
  isServiceAccountUserId,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import type { IdentityStore } from '../db/client';
import type { JtiUse } from '../bff/client-auth';
import type { DpopProof } from '../oauth/dpop';
import { audiencesOfResources, resourceTargetMismatch, targetMismatch } from '../oauth/params';
import { matchOidcExtraClaims, matchOidcSubject } from './match';
import { type JwksDocument, fetchIssuerJwks } from './ssrf-jwks';
import {
  type StoredOidcTrustPolicy,
  listActiveOidcPoliciesForBot,
  touchOidcPolicyAndConsumeReplay,
} from './store';
import {
  type VerifiedOidcJwt,
  type VerifyOidcJwtOutcome,
  decodeUnverifiedJwtType,
  decodeUnverifiedOidcIssuer,
  verifyExternalOidcJwtDetailed,
} from './verify-jwt';

export const WORKLOAD_OIDC_ALLOWED_SCOPE = 'kilo-gateway:inference';
export const WORKLOAD_OIDC_AUDIENCE = 'kilo-gateway';
export const WORKLOAD_OIDC_GATEWAY_MAX_TTL_SECONDS = 600;

export const WORKLOAD_OIDC_MCP_SCOPES = [
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
] as const;

export const WORKLOAD_OIDC_EXT_AUTH_SCOPES = [
  WORKLOAD_OIDC_ALLOWED_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
] as const;

export type WorkloadExtAuthScope = (typeof WORKLOAD_OIDC_EXT_AUTH_SCOPES)[number];

export function isWorkloadExtAuthScope(scope: string): scope is WorkloadExtAuthScope {
  return (WORKLOAD_OIDC_EXT_AUTH_SCOPES as readonly string[]).includes(scope);
}

/**
 * Per-policy scope opt-in gate:
 * - A policy whose `extraClaims.scope` names any Kilo workload/MCP scope treats that claim as an
 *   explicit allowlist across every workload scope (gateway inference and MCP alike).
 * - Existing policies without `extraClaims.scope`, or with only customer-defined non-Kilo values,
 *   authorize only `kilo-gateway:inference` and refuse MCP scopes.
 */
export function policyAllowsWorkloadScope(
  policy: Pick<StoredOidcTrustPolicy, 'extraClaims'>,
  scope: WorkloadExtAuthScope
): boolean {
  const pinnedScope = policy.extraClaims['scope'];
  const pinnedScopes =
    typeof pinnedScope === 'string' ? pinnedScope.trim().split(/\s+/).filter(Boolean) : [];
  if (pinnedScopes.some(token => isWorkloadExtAuthScope(token))) {
    return pinnedScopes.includes(scope);
  }
  return scope === WORKLOAD_OIDC_ALLOWED_SCOPE;
}

/** RFC 8707: whether `resources` name the exact target for `scope` in `environment`. */
export function namesWorkloadTarget(
  scope: WorkloadExtAuthScope,
  resources: readonly string[],
  environment: UtsEnvironment
): boolean {
  const named = audiencesOfResources(resources, environment);
  return (
    named !== null &&
    !targetMismatch([scope], named) &&
    !resourceTargetMismatch([scope], resources, environment)
  );
}

/** RFC 8707: whether `resources` name any allowed workload/MCP target in `environment`. */
export function defaultWorkloadScopeForResources(
  resources: readonly string[],
  environment: UtsEnvironment
): WorkloadExtAuthScope | null {
  if (resources.length === 0) return WORKLOAD_OIDC_ALLOWED_SCOPE;
  if (namesWorkloadTarget(WORKLOAD_OIDC_ALLOWED_SCOPE, resources, environment)) {
    return WORKLOAD_OIDC_ALLOWED_SCOPE;
  }
  if (namesWorkloadTarget(KILO_MCP_CATALOG_READ_SCOPE, resources, environment)) {
    return KILO_MCP_CATALOG_READ_SCOPE;
  }
  return null;
}

/** RFC 8707: whether `resources` name the AI gateway inference target in `environment`. */
export function namesWorkloadInferenceTarget(
  resources: readonly string[],
  environment: UtsEnvironment
): boolean {
  return namesWorkloadTarget(WORKLOAD_OIDC_ALLOWED_SCOPE, resources, environment);
}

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
  error:
    | 'invalid_request'
    | 'invalid_client'
    | 'invalid_grant'
    | 'invalid_scope'
    | 'invalid_target'
    | 'invalid_dpop_proof'
    | 'temporarily_unavailable';
  description: string;
}

export type SignWorkloadInferenceToken = (claims: {
  sub: string;
  org: string;
  aud: string;
  scope: string;
  expiresInSeconds: number;
  jti: string;
  sid?: string;
}) => Promise<string>;

export type ServiceAccountActiveStatus = 'active' | 'inactive' | 'unavailable';

export type ServiceAccountActiveAnswer =
  | ServiceAccountActiveStatus
  | { status: ServiceAccountActiveStatus; authorityVersion?: number };

export type IsServiceAccountActive = (
  orgId: string,
  botUserId: string
) => Promise<ServiceAccountActiveAnswer>;

/** Runs one database phase of a grant on a request-scoped identity-store connection. */
export type WorkloadStoreAccess = <Result>(
  work: (store: IdentityStore) => Promise<Result>
) => Promise<Result>;

/** The store access a grant was given: a request session, or one direct store. */
export type WorkloadStoreAccessSource =
  | { store: IdentityStore; withStore?: WorkloadStoreAccess }
  | { store?: undefined; withStore: WorkloadStoreAccess };

/** Resolves the store access a grant was given: a request session, or one direct store. */
export function storeAccessOf(params: WorkloadStoreAccessSource): WorkloadStoreAccess {
  if (params.withStore !== undefined) return params.withStore;
  if (params.store === undefined) throw new Error('identity store access is required');
  const store = params.store;
  return work => work(store);
}

export async function exchangeWorkloadOidcToken(
  params: WorkloadStoreAccessSource & {
    utsIssuer: string;
    environment?: UtsEnvironment;
    request: WorkloadOidcExchangeRequest;
    signInferenceToken: SignWorkloadInferenceToken;
    isServiceAccountActive: IsServiceAccountActive;
    fetchImpl?: typeof fetch;
  }
): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { utsIssuer, request, signInferenceToken, isServiceAccountActive, fetchImpl } = params;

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

  if (!isServiceAccountUserId(request.serviceAccountId)) {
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

  // An ID-JAG is sender-constrained and redeemed only at the JWT bearer grant (src/oidc-exchange/
  // id-jag.ts), and a client-authentication assertion is single-use at client_credentials only.
  const unverifiedTyp = decodeUnverifiedJwtType(request.subjectToken);
  if (unverifiedTyp === UTS_ID_JAG_JWT_TYPE) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description: 'an ID-JAG is redeemed with the JWT bearer grant, not the token exchange',
    };
  }
  if (unverifiedTyp === UTS_CLIENT_AUTHENTICATION_JWT_TYPE) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_grant',
      description:
        'a client-authentication assertion is redeemed with client_credentials, not token exchange',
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

  const access = storeAccessOf(params);
  const allPolicies = await access(store =>
    listActiveOidcPoliciesForBot(store, request.serviceAccountId)
  );
  return await mintForTrustPolicies({
    withStore: access,
    utsIssuer,
    environment: params.environment ?? 'production',
    grantType: UTS_GRANT_TYPES.tokenExchange,
    token: request.subjectToken,
    serviceAccountId: request.serviceAccountId,
    policies: allPolicies.filter(p => p.issuer === unverifiedIssuer),
    verify: { requireIat: request.subjectTokenType === UTS_ID_TOKEN_TYPE_URN },
    expiresIn: request.expiresIn,
    signInferenceToken,
    isServiceAccountActive,
    fetchImpl,
  });
}

/** Whether `value` is a complete single-use assertion replay marker. */
function isReplayMarker(value: unknown): value is JtiUse {
  if (value === null || typeof value !== 'object') return false;
  const marker = value as Partial<JtiUse>;
  return (
    marker.jkt instanceof Uint8Array &&
    marker.jkt.byteLength > 0 &&
    typeof marker.jti === 'string' &&
    marker.jti.length > 0 &&
    marker.expiresAt instanceof Date &&
    Number.isFinite(marker.expiresAt.getTime())
  );
}

/**
 * Verifies `token` against each active trust policy of one managed service account for the
 * token's issuer, then mints that account's gateway inference token for the first policy whose
 * subject pattern and extra claims match and whose `accepts` holds for the verified payload.
 * Shared by the RFC 8693 workload exchange and the ID-JAG grant (src/oidc-exchange/id-jag.ts).
 */
export async function mintForTrustPolicies(
  params: WorkloadStoreAccessSource & {
    utsIssuer: string;
    environment?: UtsEnvironment;
    grantType?: (typeof UTS_GRANT_TYPES)['tokenExchange' | 'jwtBearer' | 'clientCredentials'];
    token: string;
    serviceAccountId: string;
    policies: readonly StoredOidcTrustPolicy[];
    verify: { requireIat: boolean; typ?: string };
    accepts?: (payload: VerifiedOidcJwt['payload']) => boolean;
    /** A sender-constraining DPoP proof, recorded once before the mint so a replay is refused. */
    dpopProof?: DpopProof;
    /**
     * Optional single-use assertion replay marker derived from the verified JWT payload and recorded
     * in `uts.dpop_proofs` with an expiry that outlives `exp + clockTolerance`.
     */
    assertionReplay?: (verified: VerifiedOidcJwt['payload']) => Promise<JtiUse>;
    /** OAuth error code & HTTP status used when JWT verification or policy matching fails. */
    authFailure?: { status: number; error: 'invalid_grant' | 'invalid_client' };
    targetScope?: WorkloadExtAuthScope;
    expiresIn?: number;
    signInferenceToken: SignWorkloadInferenceToken;
    isServiceAccountActive: IsServiceAccountActive;
    fetchImpl?: typeof fetch;
  }
): Promise<WorkloadOidcMintResult | WorkloadOidcMintError> {
  const { utsIssuer, token, policies, signInferenceToken, isServiceAccountActive, fetchImpl } =
    params;
  const targetScope = params.targetScope ?? WORKLOAD_OIDC_ALLOWED_SCOPE;
  const authFailure = params.authFailure ?? { status: 400, error: 'invalid_grant' as const };
  const firstPolicy = policies[0];
  if (!firstPolicy) {
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'No active OIDC trust policies found for this service account and issuer',
    };
  }

  // Always verify strictly against each stored policy's trusted issuer URL.
  let matchedPolicy: StoredOidcTrustPolicy | null = null;
  let matchedPayload: VerifiedOidcJwt['payload'] | null = null;
  let issuerUnavailable = false;
  let refreshedThisRequest = false;
  // Request-scoped memoization: JWKS results are keyed by issuer (null = unavailable) and
  // verification outcomes by (issuer, expectedAudience) so multiple trust policies sharing an
  // issuer/audience do not repeat JWKS lookups or asymmetric signature verifications.
  const jwksByIssuer = new Map<string, JwksDocument | null>();
  const outcomesByIssuer = new Map<string, Map<string, VerifyOidcJwtOutcome>>();
  for (const policy of policies) {
    if (!policyAllowsWorkloadScope(policy, targetScope)) {
      continue;
    }
    const expectedAudience = policy.audience ?? utsIssuer;
    const outcomesForIssuer = outcomesByIssuer.get(policy.issuer);
    let outcome = outcomesForIssuer?.get(expectedAudience);
    if (outcome === undefined) {
      let jwks = jwksByIssuer.get(policy.issuer);
      if (jwks === undefined) {
        try {
          jwks = await fetchIssuerJwks(policy.issuer, { fetcher: fetchImpl });
        } catch {
          jwks = null;
        }
        jwksByIssuer.set(policy.issuer, jwks);
      }
      if (jwks === null) {
        issuerUnavailable = true;
        continue;
      }

      const expected = { ...params.verify, issuer: policy.issuer, audience: expectedAudience };
      outcome = await verifyExternalOidcJwtDetailed(token, jwks, expected);
      if (!outcome.ok && outcome.refreshable && !refreshedThisRequest) {
        // Retry at most once per request with cooldown-throttled forceRefresh ONLY when jose
        // reports a key mismatch or signature verification failure (possible JWKS rotation).
        refreshedThisRequest = true;
        try {
          const refreshedJwks = await fetchIssuerJwks(policy.issuer, {
            fetcher: fetchImpl,
            forceRefresh: true,
          });
          jwksByIssuer.set(policy.issuer, refreshedJwks);
          outcome = await verifyExternalOidcJwtDetailed(token, refreshedJwks, expected);
        } catch {
          // Do not convert a definitive token failure into 503 if forceRefresh fails.
        }
      }
      let issuerOutcomes = outcomesByIssuer.get(policy.issuer);
      if (!issuerOutcomes) {
        issuerOutcomes = new Map();
        outcomesByIssuer.set(policy.issuer, issuerOutcomes);
      }
      issuerOutcomes.set(expectedAudience, outcome);
    }
    if (!outcome.ok) {
      continue;
    }

    if (!matchOidcSubject(policy.subjectPattern, outcome.jwt.payload.sub)) {
      continue;
    }
    // A policy whose `extraClaims.scope` names any Kilo workload/MCP scope treats it as a
    // whitespace-delimited allowlist checked token-wise against the verified token's `scope`
    // claim (failing closed if missing/unmatched). Policies without such a pin keep full strict
    // `matchOidcExtraClaims` semantics on every key (including customer-defined `scope` values).
    const pinnedScope = policy.extraClaims['scope'];
    const pinnedScopes =
      typeof pinnedScope === 'string' ? pinnedScope.trim().split(/\s+/).filter(Boolean) : [];
    const pinsKiloScope = pinnedScopes.some(token => isWorkloadExtAuthScope(token));
    if (pinsKiloScope) {
      const strictExtraClaims = { ...policy.extraClaims };
      delete strictExtraClaims['scope'];
      if (!matchOidcExtraClaims(strictExtraClaims, outcome.jwt.payload)) {
        continue;
      }
      const rawScope = outcome.jwt.payload['scope'];
      const tokenScopes =
        typeof rawScope === 'string'
          ? rawScope.trim().split(/\s+/).filter(Boolean)
          : Array.isArray(rawScope)
            ? rawScope.filter((entry): entry is string => typeof entry === 'string')
            : [];
      if (!tokenScopes.includes(targetScope)) continue;
    } else if (!matchOidcExtraClaims(policy.extraClaims, outcome.jwt.payload)) {
      continue;
    }
    if (params.accepts && !params.accepts(outcome.jwt.payload)) {
      continue;
    }

    matchedPolicy = policy;
    matchedPayload = outcome.jwt.payload;
    break;
  }

  if (!matchedPolicy || !matchedPayload) {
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
      status: authFailure.status,
      error: authFailure.error,
      description: 'External OIDC token did not match any active trust policy',
    };
  }

  const requestedTtl =
    typeof params.expiresIn === 'number' && Number.isFinite(params.expiresIn)
      ? Math.floor(params.expiresIn)
      : matchedPolicy.maxTtlSeconds;
  const ttl = Math.min(
    WORKLOAD_OIDC_GATEWAY_MAX_TTL_SECONDS,
    matchedPolicy.maxTtlSeconds,
    Math.max(UTS_OIDC_MIN_TTL_SECONDS, requestedTtl)
  );

  let accountAnswer: ServiceAccountActiveAnswer;
  try {
    accountAnswer = await isServiceAccountActive(matchedPolicy.orgId, matchedPolicy.botUserId);
  } catch {
    accountAnswer = 'unavailable';
  }
  const accountStatus = typeof accountAnswer === 'string' ? accountAnswer : accountAnswer.status;
  const authorityVersion =
    typeof accountAnswer === 'string' ? undefined : accountAnswer.authorityVersion;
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
      status: authFailure.status,
      error: authFailure.error,
      description: 'Service account is suspended or deleted',
    };
  }

  const { dpopProof, assertionReplay } = params;
  let jtiUse: JtiUse | undefined;
  if (assertionReplay) {
    const resolved: unknown = await assertionReplay(matchedPayload);
    if (!isReplayMarker(resolved)) {
      return {
        ok: false,
        status: authFailure.status,
        error: authFailure.error,
        description: 'the client assertion replay marker is unavailable',
      };
    }
    jtiUse = resolved;
  }
  const targetAudience = audienceOfScope(targetScope);
  const jti = crypto.randomUUID();
  const access = storeAccessOf(params);
  const replay = await access(store =>
    touchOidcPolicyAndConsumeReplay(store, matchedPolicy.id, {
      botUserId: matchedPolicy.botUserId,
      authorityVersion,
      lastUsedAt: matchedPolicy.lastUsedAt,
      dpopProof,
      jtiUse,
      issuance: {
        environment: params.environment ?? 'production',
        grantType: params.grantType ?? UTS_GRANT_TYPES.tokenExchange,
        orgId: matchedPolicy.orgId,
        scope: targetScope,
        audience: targetAudience,
        lifetimeSeconds: ttl,
        jti,
      },
    })
  );
  if (replay.authorityFenced) {
    return {
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: 'Service account authority is changing',
    };
  }
  if (replay.subjectRevoked) {
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'Service account is revoked or deleted',
    };
  }
  if (!replay.active) {
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'OIDC trust policy is no longer active',
    };
  }
  if (dpopProof && !replay.dpopConsumed) {
    return {
      ok: false,
      status: 400,
      error: 'invalid_dpop_proof',
      description: 'the DPoP proof was used before',
    };
  }
  if (assertionReplay && !replay.assertionConsumed) {
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'the assertion jti was used before',
    };
  }

  const accessToken = await signInferenceToken({
    jti,
    sub: matchedPolicy.botUserId,
    org: matchedPolicy.orgId,
    aud: targetAudience,
    scope: targetScope,
    expiresInSeconds: ttl,
    sid: matchedPolicy.id,
  });

  return {
    ok: true,
    accessToken,
    expiresIn: ttl,
    scope: targetScope,
    orgId: matchedPolicy.orgId,
    botUserId: matchedPolicy.botUserId,
    policyId: matchedPolicy.id,
  };
}
