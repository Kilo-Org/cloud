import {
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_CATALOG_READ_SCOPE,
  UTS_CLIENT_AUTHENTICATION_JWT_TYPE,
  UTS_ID_JAG_JWT_TYPE,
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
import { classifyFailure } from '../oauth/errors';
import { audiencesOfResources, resourceTargetMismatch, targetMismatch } from '../oauth/params';
import { matchOidcExtraClaims, matchOidcSubject } from './match';
import { type IssuerJwksResult, fetchIssuerJwksWithStatus } from './ssrf-jwks';
import {
  type StoredOidcTrustPolicy,
  type WorkloadGrantType,
  claimWorkloadDeniedAudit,
  listActiveOidcPoliciesForBot,
  recordWorkloadTokenDenied,
  recordWorkloadTokenIssued,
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
    | 'server_error'
    | 'temporarily_unavailable';
  description: string;
}

/** `unavailable`: a later mint can succeed. `misconfigured`: no retry fixes it. */
export type WorkloadSignOutcome =
  | { status: 'signed'; token: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason?: string };

export type SignWorkloadInferenceToken = (claims: {
  jti: string;
  sub: string;
  org: string;
  aud: string;
  scope: string;
  expiresInSeconds: number;
  sid?: string;
}) => Promise<WorkloadSignOutcome>;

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
    environment: UtsEnvironment;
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
    environment: params.environment,
    grantType: 'token_exchange',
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

/** The external token's `jti`; `jwtVerify` checks no type for it, and a plain JWT may omit it. */
function externalTokenId(payload: VerifiedOidcJwt['payload']): string | undefined {
  const jti: unknown = payload.jti;
  return typeof jti === 'string' ? jti : undefined;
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
 * Shared by the RFC 8693 workload exchange, the ID-JAG grant (src/oidc-exchange/id-jag.ts) and
 * client_credentials (src/oidc-exchange/client-credentials.ts).
 *
 * The `token.issued` row is written only after the signer returned a token, and before the token
 * leaves UTS, so every row names a signed token and every delivered token has a row. A token whose
 * signature verified and that is then refused leaves a rate-limited `token.denied` row.
 */
export async function mintForTrustPolicies(
  params: WorkloadStoreAccessSource & {
    utsIssuer: string;
    environment: UtsEnvironment;
    grantType: WorkloadGrantType;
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

  const access = storeAccessOf(params);
  /** Audits the refusal of a verified external token; a failed write never changes the answer. */
  const auditDenied = async (
    policy: StoredOidcTrustPolicy,
    payload: VerifiedOidcJwt['payload'],
    reason: string
  ): Promise<void> => {
    if (!claimWorkloadDeniedAudit(policy.id, `${params.grantType}:${reason}`)) return;
    try {
      await access(store =>
        recordWorkloadTokenDenied(store, {
          environment: params.environment,
          grantType: params.grantType,
          policy,
          subject: payload.sub,
          externalTokenId: externalTokenId(payload),
          scope: targetScope,
          reason,
        })
      );
    } catch (error) {
      classifyFailure(error, 'workload_token_denied');
    }
  };

  // Always verify strictly against each stored policy's trusted issuer URL.
  let matchedPolicy: StoredOidcTrustPolicy | null = null;
  let matchedPayload: VerifiedOidcJwt['payload'] | null = null;
  // The first policy that refused the token after its signature verified.
  let verifiedRefusal: {
    policy: StoredOidcTrustPolicy;
    payload: VerifiedOidcJwt['payload'];
    reason: string;
  } | null = null;
  let issuerUnavailable = false;
  let refreshedThisRequest = false;
  // Request-scoped memoization: JWKS results are keyed by issuer (null = unavailable) and
  // verification outcomes by (issuer, expectedAudience) so multiple trust policies sharing an
  // issuer/audience do not repeat JWKS lookups or asymmetric signature verifications.
  const jwksByIssuer = new Map<string, IssuerJwksResult | null>();
  const outcomesByIssuer = new Map<string, Map<string, VerifyOidcJwtOutcome>>();
  for (const policy of policies) {
    // The scope opt-in is decided after verification, so a verified token that asks for a scope its
    // policy does not allow is audited.
    const scopeAllowed = policyAllowsWorkloadScope(policy, targetScope);
    const expectedAudience = policy.audience ?? utsIssuer;
    const outcomesForIssuer = outcomesByIssuer.get(policy.issuer);
    let outcome = outcomesForIssuer?.get(expectedAudience);
    if (outcome === undefined) {
      let keys = jwksByIssuer.get(policy.issuer);
      if (keys === undefined) {
        try {
          keys = await fetchIssuerJwksWithStatus(policy.issuer, { fetcher: fetchImpl });
        } catch (error) {
          keys = null;
          console.warn(
            JSON.stringify({
              event: 'uts.oidc.issuer_unavailable',
              issuer: policy.issuer,
              error: String(error),
            })
          );
        }
        jwksByIssuer.set(policy.issuer, keys);
      }
      if (keys === null) {
        if (scopeAllowed) issuerUnavailable = true;
        continue;
      }

      const expected = { ...params.verify, issuer: policy.issuer, audience: expectedAudience };
      outcome = await verifyExternalOidcJwtDetailed(token, keys.jwks, {
        ...expected,
        declaredIssuer: keys.issuer,
      });
      if (!outcome.ok && outcome.refreshable && !refreshedThisRequest) {
        // Retry at most once per request with cooldown-throttled forceRefresh ONLY when jose
        // reports a key mismatch or signature verification failure (possible JWKS rotation).
        refreshedThisRequest = true;
        try {
          const refreshed = await fetchIssuerJwksWithStatus(policy.issuer, {
            fetcher: fetchImpl,
            forceRefresh: true,
          });
          jwksByIssuer.set(policy.issuer, refreshed);
          outcome = await verifyExternalOidcJwtDetailed(token, refreshed.jwks, {
            ...expected,
            declaredIssuer: refreshed.issuer,
          });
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

    const { payload } = outcome.jwt;
    if (!scopeAllowed) {
      verifiedRefusal ??= { policy, payload, reason: 'scope_not_allowed' };
      continue;
    }
    if (!matchOidcSubject(policy.subjectPattern, payload.sub)) {
      verifiedRefusal ??= { policy, payload, reason: 'subject_mismatch' };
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
      if (!matchOidcExtraClaims(strictExtraClaims, payload)) {
        verifiedRefusal ??= { policy, payload, reason: 'claims_mismatch' };
        continue;
      }
      const rawScope = payload['scope'];
      const tokenScopes =
        typeof rawScope === 'string'
          ? rawScope.trim().split(/\s+/).filter(Boolean)
          : Array.isArray(rawScope)
            ? rawScope.filter((entry): entry is string => typeof entry === 'string')
            : [];
      if (!tokenScopes.includes(targetScope)) {
        verifiedRefusal ??= { policy, payload, reason: 'scope_not_granted' };
        continue;
      }
    } else if (!matchOidcExtraClaims(policy.extraClaims, payload)) {
      verifiedRefusal ??= { policy, payload, reason: 'claims_mismatch' };
      continue;
    }
    if (params.accepts && !params.accepts(payload)) {
      verifiedRefusal ??= { policy, payload, reason: 'assertion_not_acceptable' };
      continue;
    }

    matchedPolicy = policy;
    matchedPayload = payload;
    break;
  }

  if (!matchedPolicy || !matchedPayload) {
    if (issuerUnavailable) {
      return {
        ok: false,
        status: 503,
        error: 'temporarily_unavailable',
        description:
          'OIDC issuer metadata or JWKS is unavailable, or its metadata does not name the trusted issuer',
      };
    }
    if (verifiedRefusal) {
      await auditDenied(verifiedRefusal.policy, verifiedRefusal.payload, verifiedRefusal.reason);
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
    await auditDenied(matchedPolicy, matchedPayload, 'service_account_inactive');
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
  const replay = await access(store =>
    touchOidcPolicyAndConsumeReplay(store, matchedPolicy.id, {
      botUserId: matchedPolicy.botUserId,
      authorityVersion,
      lastUsedAt: matchedPolicy.lastUsedAt,
      dpopProof,
      jtiUse,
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
    await auditDenied(matchedPolicy, matchedPayload, 'service_account_revoked');
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'Service account is revoked or deleted',
    };
  }
  if (!replay.active) {
    await auditDenied(matchedPolicy, matchedPayload, 'policy_revoked');
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'OIDC trust policy is no longer active',
    };
  }
  if (dpopProof && !replay.dpopConsumed) {
    await auditDenied(matchedPolicy, matchedPayload, 'dpop_replay');
    return {
      ok: false,
      status: 400,
      error: 'invalid_dpop_proof',
      description: 'the DPoP proof was used before',
    };
  }
  if (assertionReplay && !replay.assertionConsumed) {
    await auditDenied(matchedPolicy, matchedPayload, 'assertion_replay');
    return {
      ok: false,
      status: authFailure.status,
      error: authFailure.error,
      description: 'the assertion jti was used before',
    };
  }

  const targetAudience = audienceOfScope(targetScope);
  const tokenId = crypto.randomUUID();
  const signed = await signInferenceToken({
    jti: tokenId,
    sub: matchedPolicy.botUserId,
    org: matchedPolicy.orgId,
    aud: targetAudience,
    scope: targetScope,
    expiresInSeconds: ttl,
    sid: matchedPolicy.id,
  });
  if (signed.status !== 'signed') {
    console.error(
      JSON.stringify({
        event: 'uts.oidc.sign_failed',
        status: signed.status,
        ...(signed.status === 'misconfigured' ? { reason: signed.reason } : {}),
        grantType: params.grantType,
        policyId: matchedPolicy.id,
      })
    );
    if (signed.status === 'misconfigured') {
      return {
        ok: false,
        status: 500,
        error: 'server_error',
        description: 'Token signing is misconfigured',
      };
    }
    return {
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      description: jtiUse
        ? 'Token signing is temporarily unavailable; the single-use assertion was consumed, so generate a new one before retrying'
        : 'Token signing is temporarily unavailable; retry the request',
    };
  }
  await access(store =>
    recordWorkloadTokenIssued(store, {
      environment: params.environment,
      grantType: params.grantType,
      policy: matchedPolicy,
      subject: matchedPayload.sub,
      externalTokenId: externalTokenId(matchedPayload),
      scope: targetScope,
      tokenId,
      audience: targetAudience,
      lifetimeSeconds: ttl,
    })
  );

  return {
    ok: true,
    accessToken: signed.token,
    expiresIn: ttl,
    scope: targetScope,
    orgId: matchedPolicy.orgId,
    botUserId: matchedPolicy.botUserId,
    policyId: matchedPolicy.id,
  };
}
