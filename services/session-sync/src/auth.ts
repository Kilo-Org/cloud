import type { WorkerDb } from '@kilocode/db/client';
import { device_sessions, kilocode_users, organizations } from '@kilocode/db/schema';
import {
  DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY,
  isOrganizationLocalSessionSyncPolicy,
  ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES,
} from '@kilocode/db/schema-types';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  developmentScopeEntry,
  isInteractiveUserUtsGrant,
  SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
  type UtsAccessTokenClaims,
} from '@kilocode/uts-contracts';
import { isBlockedAccount } from '@kilocode/worker-utils/account-access';
import { clientGeoContext } from '@kilocode/worker-utils/client-geo';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import {
  decodeSessionTranscriptClaims,
  RUNTIME_PROXY_ORIGIN_HEADER,
  SESSION_TRANSCRIPT_CLAIMS_HEADER,
  SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
  SESSION_TRANSCRIPT_TOKEN_ISSUER,
  SESSION_TRANSCRIPT_TOKEN_SCHEME,
  SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { KILO_API_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  classifyKiloDelegationCredential,
  verifyKiloTokenForPolicy,
  type KiloDelegationCredentialFailureReason,
} from '@kilocode/worker-utils/kilo-token-policy';
import { organizationAccessQuery } from '@kilocode/worker-utils/organization-membership';
import {
  admitsInteractiveOrganizationCredentialFromRow,
  organizationSsoAuthorityRowsSql,
  organizationSsoDomainsSql,
} from '@kilocode/worker-utils/organization-sso';
import { observeUserAuth } from '@kilocode/worker-utils/user-auth-observation';
import { and, eq, exists, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { decodeJwt, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import {
  createUtsUserGate,
  RESOURCE_METADATA_PATH,
  stsFeedAuthFromEnv,
  userBearerFamily,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsUserGate,
  type UtsUserGateConfig,
} from '@kilocode/worker-uts-auth';

import {
  exchangeRequestSchema,
  principalSchema,
  sessionIDSchema,
  type Principal,
} from './protocol';
import { rateLimit } from './rate-limit';
import { jsonResponse, requestMetrics, timed } from './metrics';
import { clientGeoHashKey, readSessionSyncSecret, type SessionSyncSecretsEnv } from './secrets';
import { exchangeCloudAgentUpload, type CloudAgentUploadEnv } from './cloud-agent-upload';
import { internalReceiver, SESSION_TRANSCRIPT_ROUTE } from './internal-receiver';
import {
  localSessionSyncPolicyQuery,
  readLocalSessionSyncPolicy,
} from './local-session-sync-policy';
import { getSessionSyncDb } from './postgres';
import { readRequestBytes, type RequestBodyFailure } from './request-body';
import type { UtsTicketRedeemerBinding } from '@kilocode/worker-uts-auth/ticket';
import { RETRY_AFTER } from './http-error';
import grantContract from './session-grant-contract.json';

export type { Principal };

/**
 * The runtime secrets are read only through `src/secrets.ts` as the STS bundle;
 * `SessionSyncSecretsEnv` types the binding as optional so a direct read fails type-checking.
 */
export type AuthEnv = CloudAgentUploadEnv &
  SessionSyncSecretsEnv & {
    HYPERDRIVE: Hyperdrive;
    EXCHANGE_IP_LIMITER?: RateLimit;
    EXCHANGE_ACCOUNT_LIMITER?: RateLimit;
    /** The UTS feed Worker's `FeedReader` entrypoint, bound with this Worker's deployed name. */
    UTS_FEED?: UtsFeedBinding;
    /** The UTS mint Worker's `TicketRedeemer` entrypoint, which consumes one-use live tickets. */
    UTS_TICKETS?: UtsTicketRedeemerBinding;
    /** The STS receiver settings `src/internal.ts` reads; the transcript STS arm reads them too. */
    STS_ENVIRONMENT?: string;
    STS_RESOURCE_ORIGIN?: string;
  };

const GRANT_VERSION = grantContract.version;
const GRANT_ALGORITHM = grantContract.algorithm;
const GRANT_TYPE = grantContract.type;
const GRANT_ISSUER = grantContract.issuer;
const GRANT_AUDIENCE = grantContract.audience;
// Bounds how long a revoked or blocked account keeps sync access, and how often clients exchange.
const GRANT_TTL_SECONDS = grantContract.ttlSeconds;
const GRANT_REQUIRED_CLAIMS = grantContract.requiredClaims;
const MIN_GRANT_SECRET_BYTES = 32;
const MAX_EXCHANGE_BODY_BYTES = 1024;
const MAX_EXCHANGE_ORIGIN_PROOF_LENGTH = 128;
/** Only issue-time checks tolerate skew; expiration remains a hard deadline. */
export const AUTH_CLOCK_SKEW_SECONDS = grantContract.clockSkewSeconds;

/**
 * The UTS contract of `POST /v1/auth/exchange`: a session-bound user token for this one scope. The
 * body's `organizationID` selects the route. Without one the grant is personal and the token must
 * not be bound to an organization. With one the token must be bound to exactly that organization
 * (design 5.8, Q17), and the membership check still runs as for a legacy credential.
 */
const userGateConfig: UtsUserGateConfig<SessionSyncUserRoute> = {
  audience: SESSION_SYNC_GRANTS_EXCHANGE_SCOPE.slice(
    0,
    SESSION_SYNC_GRANTS_EXCHANGE_SCOPE.indexOf(':')
  ),
  routes: {
    exchange: {
      scope: SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
      requiresSession: true,
      org: 'forbidden',
    },
    organizationExchange: {
      scope: SESSION_SYNC_GRANTS_EXCHANGE_SCOPE,
      requiresSession: true,
      org: 'required',
    },
  },
};
export const sessionSyncUserGate = createUtsUserGate(userGateConfig);
const developmentUserGate = createUtsUserGate({
  ...userGateConfig,
  scopeRegistry: developmentScopeEntry,
});
export type SessionSyncUserRoute = 'exchange' | 'organizationExchange';

const numericDate = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const grantLocalSessionSync = z.enum([...ORGANIZATION_LOCAL_SESSION_SYNC_POLICIES, 'unavailable']);
export type GrantLocalSessionSync = z.infer<typeof grantLocalSessionSync>;

// The principal is validated separately so grants and exchange share one schema.
const grantClaims = z
  .strictObject({
    version: z.literal(GRANT_VERSION),
    iss: z.literal(GRANT_ISSUER),
    aud: z.literal(GRANT_AUDIENCE),
    sub: z.string(),
    iat: numericDate,
    exp: numericDate,
    tenant: z.unknown(),
    env: z.string().min(1),
    localSessionSync: grantLocalSessionSync.optional(),
  })
  .refine(claims => claims.exp > claims.iat && claims.exp - claims.iat <= GRANT_TTL_SECONDS);

type ExchangeBody = z.infer<typeof exchangeRequestSchema>;

type UtsAccountIdentity = {
  amr: readonly string[] | undefined;
  interactive: boolean;
  ssoOrganizationId?: string;
  tokenOrganizationId?: string;
};

/**
 * A verified Kilo credential. A legacy credential carries the pepper and the device session the
 * database must still confirm; a UTS token was checked against the revocation feed, which covers
 * both (`revoked_before` and the revoked `sid`).
 */
type AccountCredential =
  | {
      kind: 'legacy';
      userID: string;
      pepper: string | null;
      deviceSessionID: string | undefined;
    }
  | ({ kind: 'uts'; userID: string } & UtsAccountIdentity);
type Credential = AccountCredential & { expiresAt: number };

/** Refuses a secret that is missing or shorter than the minimum this Worker requires. */
function requireSecret(value: string, minBytes: number): string {
  if (!value || new TextEncoder().encode(value).byteLength < minBytes) {
    throw new Error('Secret is not configured');
  }
  return value;
}

function requireAuthEnvironment(env: AuthEnv): string | Response {
  if (env.ENVIRONMENT) return env.ENVIRONMENT;
  console.error('Session sync auth configuration error', { missing: 'ENVIRONMENT' });
  return failure(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
}

function utsGateContext(env: AuthEnv, environment: string, ctx?: SecretsExecutionContext) {
  const bearerEnv: UserBearerEnv = {
    environment,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, environment, 'session-sync'),
  };
  return { bearerEnv, waitUntil: (promise: Promise<unknown>) => ctx?.waitUntil(promise) };
}

type UtsAccountIdentityClaims = Pick<UtsAccessTokenClaims, 'amr' | 'org' | 'sso_org'> &
  Parameters<typeof isInteractiveUserUtsGrant>[0];

function utsAccountIdentity(claims: UtsAccountIdentityClaims): UtsAccountIdentity {
  return {
    amr: claims.amr,
    interactive: isInteractiveUserUtsGrant(claims),
    ...(claims.org !== undefined && { tokenOrganizationId: claims.org }),
    ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
  };
}

/** Shared signing key; ticket audiences remain distinct from sync grants. */
export async function syncSigningKey(
  env: SessionSyncSecretsEnv,
  ctx?: SecretsExecutionContext
): Promise<Uint8Array> {
  return new TextEncoder().encode(
    requireSecret(
      await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', ctx, MIN_GRANT_SECRET_BYTES),
      MIN_GRANT_SECRET_BYTES
    )
  );
}

function failure(status: number, code: string, message: string): Response {
  return jsonResponse(
    { error: { code, message } },
    { status, headers: { 'Cache-Control': 'no-store' } }
  );
}

function invalidCredential(message = 'The Kilo credential is invalid or expired'): Response {
  return failure(401, 'invalid_credential', message);
}

function unsupportedCredential(message: string): Response {
  return failure(403, 'unsupported_credential', message);
}

function normalizeLocalSessionSyncPolicy(policy: unknown): GrantLocalSessionSync {
  return isOrganizationLocalSessionSyncPolicy(policy) ? policy : 'unavailable';
}

function localWritePolicyDecision(policy: unknown): Response | undefined {
  if (policy === 'allow') return undefined;
  if (policy === 'deny') {
    return failure(
      403,
      'organization_session_sync_disabled',
      'This organization has disabled local session sync'
    );
  }
  const response = failure(
    503,
    'organization_session_sync_policy_unavailable',
    'The organization session sync policy is temporarily unavailable'
  );
  response.headers.set('Retry-After', RETRY_AFTER.service_overloaded);
  return response;
}

function unavailable(operation: 'exchange' | 'authorize', error: unknown): Response {
  console.error('Session sync auth dependency failure', {
    operation,
    errorClass: error instanceof Error ? error.name : typeof error,
  });
  return failure(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
}

/**
 * The answer to an exchange without a bearer; it reads no body, secret or feed. The legacy answer
 * is unchanged. A mode that admits UTS adds a `WWW-Authenticate` challenge naming the resource
 * metadata exactly when this deployment serves it, so a UTS client can discover the issuer. The
 * gate's own refusals stand: `disabled` answers its challenge and an unknown mode answers 500.
 */
async function missingCredential(
  bearerEnv: UserBearerEnv,
  gate: UtsUserGate<SessionSyncUserRoute>,
  waitUntil: (promise: Promise<unknown>) => void
): Promise<Response> {
  // A missing bearer reaches no verifier: `legacy-only` and `legacy-and-uts` answer `legacy`,
  // `uts-only` answers `no_bearer` (or 500 while UTS is unconfigured), from configuration alone.
  const decision = await gate.decide(null, bearerEnv, 'exchange', waitUntil);
  if (decision.kind === 'refused' && decision.reason !== 'no_bearer') return decision.response;
  const response = failure(401, 'unauthenticated', 'A Kilo bearer credential is required');
  // `metadata` reads configuration only: 200 with the resource while it is served, else 404.
  const metadata = gate.metadata(bearerEnv);
  if (metadata.ok) {
    const { resource } = await metadata.json<{ resource: string }>();
    response.headers.set(
      'WWW-Authenticate',
      `Bearer resource_metadata="${resource}${RESOURCE_METADATA_PATH}"`
    );
  }
  return response;
}

function exchangeBodyFailure(reason: RequestBodyFailure): Response {
  if (reason === 'missing') return failure(400, 'invalid_request', 'A JSON body is required');
  if (reason === 'too_large')
    return failure(413, 'payload_too_large', 'The request body is too large');
  if (reason === 'timeout') return failure(408, 'request_timeout', 'The request body timed out');
  if (reason === 'aborted') return failure(400, 'invalid_request', 'The request body was aborted');
  return failure(400, 'invalid_request', 'The request body could not be read');
}

async function readExchangeBody(request: Request): Promise<ExchangeBody | Response> {
  const read = await readRequestBytes(request, MAX_EXCHANGE_BODY_BYTES);
  if (!read.ok) return exchangeBodyFailure(read.reason);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(read.bytes);
  } catch {
    return failure(400, 'invalid_request', 'The request body could not be read');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return failure(400, 'invalid_request', 'The request body is not valid JSON');
  }
  const parsed = exchangeRequestSchema.safeParse(json);
  if (!parsed.success) return failure(400, 'invalid_request', 'The request body is invalid');
  return parsed.data;
}

function credentialFailure(reason: KiloDelegationCredentialFailureReason): Response {
  if (reason === 'unverified' || reason === 'expired' || reason === 'missing_device_session') {
    return invalidCredential();
  }
  if (reason === 'missing_pepper') {
    return unsupportedCredential('Service credentials cannot obtain sync grants');
  }
  if (reason === 'unsupported_purpose') {
    return unsupportedCredential('Delegated credentials cannot obtain sync grants');
  }
  if (reason === 'unsupported_legacy') {
    return unsupportedCredential('Unsupported legacy credential context');
  }
  return unsupportedCredential('Restricted credentials cannot obtain sync grants');
}

/**
 * Accepts a human or device Kilo API credential, mirroring the web resource
 * delegation rules. Delegated workload, internal service, runtime, and other
 * restricted credentials cannot obtain a sync grant.
 */
async function verifyCredential(
  token: string,
  secret: string,
  environment: string
): Promise<Credential | Response> {
  const auth = await verifyKiloTokenForPolicy(token, secret, {
    audience: KILO_API_AUDIENCE,
    mode: 'allow-legacy',
  }).catch(() => undefined);
  if (!auth) return invalidCredential();
  const { claims } = auth;
  if (claims.env !== environment) return invalidCredential();
  const classification = classifyKiloDelegationCredential(auth);
  if (!classification.eligible) return credentialFailure(classification.reason);
  return {
    kind: 'legacy',
    userID: auth.userId,
    pepper: claims.apiTokenPepper ?? null,
    expiresAt: claims.exp,
    deviceSessionID: classification.deviceSessionId,
  };
}

type AccountCheckResult =
  | { denied: Response }
  | { denied?: undefined; localSessionSync?: GrantLocalSessionSync };

const parentOrganizations = alias(organizations, 'worker_sso_policy_parent_organizations');

async function checkAccount(
  db: WorkerDb,
  credential: AccountCredential,
  organizationID: string | undefined,
  denial?: ExchangeDenial,
  readLocalSyncPolicy = false
): Promise<AccountCheckResult> {
  const deviceSessionID =
    credential.kind === 'uts' || credential.deviceSessionID === undefined
      ? undefined
      : z.uuid().safeParse(credential.deviceSessionID);
  const readPolicy = readLocalSyncPolicy && organizationID !== undefined;
  // Organization ids may arrive in either UUID case; the join and policy lookup are canonical.
  const ssoOrganizationID =
    credential.kind === 'uts' && credential.interactive ? organizationID?.toLowerCase() : undefined;
  const [user] = await db
    .select({
      pepper: kilocode_users.api_token_pepper,
      blockedReason: kilocode_users.blocked_reason,
      blockedAt: kilocode_users.blocked_at,
      deviceSessionActive: deviceSessionID?.success
        ? exists(
            db
              .select({ id: device_sessions.id })
              .from(device_sessions)
              .where(
                and(
                  eq(device_sessions.id, deviceSessionID.data),
                  eq(device_sessions.kilo_user_id, credential.userID),
                  isNull(device_sessions.revoked_at)
                )
              )
          ).mapWith(Boolean)
        : sql<boolean>`false`,
      organizationAccess:
        organizationID === undefined
          ? sql<boolean>`true`
          : exists(
              organizationAccessQuery(db, {
                kiloUserId: credential.userID,
                organizationId: organizationID,
              })
            ).mapWith(Boolean),
      ...(readPolicy && {
        localSessionSyncPolicy: sql<
          string | null
        >`(${localSessionSyncPolicyQuery(db, organizationID)})`,
      }),
      ...(ssoOrganizationID !== undefined && {
        ssoOrganization: {
          id: organizations.id,
          deletedAt: organizations.deleted_at,
          domains: organizationSsoDomainsSql(organizations.id),
          domainAuthorities: organizationSsoAuthorityRowsSql(organizations.id),
          parentOrganizationId: organizations.parent_organization_id,
          parentId: parentOrganizations.id,
          parentDeletedAt: parentOrganizations.deleted_at,
          parentDomains: organizationSsoDomainsSql(parentOrganizations.id),
          parentParentOrganizationId: parentOrganizations.parent_organization_id,
          workosOrganizationId: organizations.external_org_id,
          parentWorkosOrganizationId: parentOrganizations.external_org_id,
        },
      }),
    })
    .from(kilocode_users)
    .leftJoin(
      organizations,
      ssoOrganizationID === undefined
        ? sql<boolean>`false`
        : eq(organizations.id, ssoOrganizationID)
    )
    .leftJoin(
      parentOrganizations,
      ssoOrganizationID === undefined
        ? sql<boolean>`false`
        : eq(organizations.parent_organization_id, parentOrganizations.id)
    )
    .where(eq(kilocode_users.id, credential.userID))
    .limit(1);
  if (!user || (credential.kind === 'legacy' && user.pepper !== credential.pepper)) {
    return { denied: invalidCredential() };
  }
  if (isBlockedAccount(user)) {
    if (denial !== undefined) denial.code = 'account_blocked';
    return { denied: failure(403, 'account_blocked', 'The account is blocked') };
  }

  if (deviceSessionID !== undefined) {
    if (!deviceSessionID.success) return { denied: invalidCredential() };
    if (!user.deviceSessionActive) {
      return { denied: invalidCredential('The device session is no longer active') };
    }
  }

  if (!user.organizationAccess) {
    if (denial !== undefined) denial.code = 'organization_access_denied';
    return {
      denied: failure(403, 'organization_access_denied', 'Organization access is required'),
    };
  }

  // An interactive user token acting for an organization answers to that organization's live SSO
  // policy. A workload or delegated token keeps its grant-based admission.
  const ssoOrganization = user.ssoOrganization;
  if (ssoOrganizationID !== undefined && credential.kind === 'uts') {
    // An unmatched left join can surface as a missing join or all-null columns; either way the
    // organization row was not loaded and the policy refuses the credential.
    const admitted =
      ssoOrganization != null &&
      ssoOrganization.id != null &&
      (await admitsInteractiveOrganizationCredentialFromRow(db, {
        organizationId: ssoOrganizationID,
        organization: {
          id: ssoOrganization.id,
          deletedAt: ssoOrganization.deletedAt ?? null,
          domains: ssoOrganization.domains ?? [],
          ...(ssoOrganization.domainAuthorities != null && {
            domainAuthorities: ssoOrganization.domainAuthorities,
          }),
          parentOrganizationId: ssoOrganization.parentOrganizationId ?? null,
          parentId: ssoOrganization.parentId ?? null,
          parentDeletedAt: ssoOrganization.parentDeletedAt ?? null,
          parentDomains: ssoOrganization.parentDomains ?? [],
          parentParentOrganizationId: ssoOrganization.parentParentOrganizationId ?? null,
          workosOrganizationId: ssoOrganization.workosOrganizationId ?? null,
          parentWorkosOrganizationId: ssoOrganization.parentWorkosOrganizationId ?? null,
        },
        amr: credential.amr,
        ...(credential.tokenOrganizationId !== undefined && {
          tokenOrganizationId: credential.tokenOrganizationId,
        }),
        ...(credential.ssoOrganizationId !== undefined && {
          ssoOrganizationId: credential.ssoOrganizationId,
        }),
      }));
    if (!admitted) {
      if (denial !== undefined) denial.code = 'sso_required';
      return { denied: failure(403, 'sso_required', 'Single sign-on is required') };
    }
  }
  return readPolicy
    ? { localSessionSync: normalizeLocalSessionSyncPolicy(user.localSessionSyncPolicy) }
    : {};
}

/** Recheck the account and organization on every directly admitted UTS request. */
export async function authorizeUtsAccount(
  env: Pick<AuthEnv, 'HYPERDRIVE'>,
  principal: Principal,
  identity: UtsAccountIdentity = {
    amr: undefined,
    interactive: false,
  },
  localWrite = false
): Promise<Response | undefined> {
  const organizationID = principal.tenant.type === 'organization' ? principal.tenant.id : undefined;
  try {
    const account = await checkAccount(
      getSessionSyncDb(env.HYPERDRIVE.connectionString),
      { kind: 'uts', userID: principal.userID, ...identity },
      organizationID,
      undefined,
      localWrite
    );
    if (account.denied) return account.denied;
    return localWrite && organizationID !== undefined
      ? localWritePolicyDecision(account.localSessionSync)
      : undefined;
  } catch (error) {
    if (localWrite && organizationID !== undefined) {
      console.error('Session sync auth dependency failure', {
        operation: 'authorize',
        errorClass: error instanceof Error ? error.name : typeof error,
      });
      return localWritePolicyDecision('unavailable');
    }
    return unavailable('authorize', error);
  }
}

/** The fixed refusal code of one exchange, carried beside the untouched response. */
type ExchangeDenial = { code?: string; gateReason?: string };

const DENIAL_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Handles `POST /v1/auth/exchange`. `gate` is the UTS gate; tests pass one built on their own
 * fixture keys and scope registry.
 *
 * A 403 is a refused credential, which is the interesting case for a log reader: every refusal
 * path records its fixed code beside the response it returns, so this handler logs the code
 * without reading the response body and returns that response exactly as built.
 */
export async function exchange(
  request: Request,
  env: AuthEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<SessionSyncUserRoute> = env.ENVIRONMENT === 'development'
    ? developmentUserGate
    : sessionSyncUserGate
): Promise<Response> {
  const denial: ExchangeDenial = {};
  const response = await exchangeRequest(request, env, ctx, gate, denial);
  if (response.status === 403) {
    // The refusal is already decided: never make the caller wait for a cold STS bundle here.
    const log = (async () => {
      const hashKey = await clientGeoHashKey(env, ctx);
      console.warn(
        JSON.stringify({
          event: 'session_sync.auth_exchange_denied',
          status: 403,
          code:
            denial.code !== undefined && DENIAL_CODE.test(denial.code) ? denial.code : 'unknown',
          ...(denial.gateReason === undefined ? {} : { gateReason: denial.gateReason }),
          ...(await clientGeoContext(request, { hashKey })),
        })
      );
    })();
    if (ctx !== undefined) ctx.waitUntil(log);
    else void log;
  }
  return response;
}

/**
 * Keys the exchange IP limiter. External requests always use their client IP. Hosted Cloud Agent
 * sandboxes reach this Worker through a service binding without `CF-Connecting-IP`, carrying a
 * per-sandbox origin proof instead; each gets its own bucket while every bucket stays bounded.
 */
export function exchangeRateLimitKey(request: Request): string {
  const clientIP = request.headers.get('CF-Connecting-IP');
  if (clientIP) return clientIP;
  const originProof = request.headers.get(RUNTIME_PROXY_ORIGIN_HEADER);
  if (originProof && originProof.length <= MAX_EXCHANGE_ORIGIN_PROOF_LENGTH) {
    return `cloud-agent:${originProof}`;
  }
  return 'local';
}

async function exchangeRequest(
  request: Request,
  env: AuthEnv,
  ctx: SecretsExecutionContext | undefined,
  gate: UtsUserGate<SessionSyncUserRoute>,
  denial: ExchangeDenial
): Promise<Response> {
  if (request.method !== 'POST') {
    return failure(405, 'method_not_allowed', 'Use POST for credential exchange');
  }
  const environment = requireAuthEnvironment(env);
  if (environment instanceof Response) return environment;
  const ipDenied = await rateLimit(env.EXCHANGE_IP_LIMITER, exchangeRateLimitKey(request));
  if (ipDenied) return ipDenied;
  const { bearerEnv, waitUntil } = utsGateContext(env, environment, ctx);
  const token = extractBearerToken(request.headers.get('Authorization'));
  if (!token) return missingCredential(bearerEnv, gate, waitUntil);
  const body = await readExchangeBody(request);
  if (body instanceof Response) return body;
  const hosted = await exchangeCloudAgentUpload(
    token,
    body.organizationID,
    env,
    request.headers.get(RUNTIME_PROXY_ORIGIN_HEADER) ?? undefined
  );
  if (hosted) {
    if (hosted.status === 403) denial.code = 'organization_access_denied';
    return hosted;
  }

  try {
    // The body's organization selects the route, so a personal token cannot reach an organization
    // tenant and an organization-bound token cannot reach a personal one or another organization.
    const decision = await gate.decide(
      token,
      bearerEnv,
      body.organizationID === undefined ? 'exchange' : 'organizationExchange',
      waitUntil,
      body.organizationID
    );
    if (decision.kind === 'refused') {
      // The gate carries the public code its body names and its internal reason separately;
      // neither is parsed back out of the response.
      if (decision.response.status === 403) {
        denial.code = decision.code;
        denial.gateReason = decision.reason;
      }
      return decision.response;
    }
    let credential: Credential | Response;
    if (decision.kind === 'uts') {
      // A UTS access token is already the resource-bound device credential: it is verified
      // against the live revocation feed by the gate above, names the exact device session, and
      // is signed by the issuer rather than this Worker. The exchange confirms the same account
      // and tenant and returns it unchanged; there is no Worker-local signing secret.
      credential = {
        kind: 'uts',
        userID: decision.caller.userId,
        expiresAt: decision.claims.exp,
        ...utsAccountIdentity(decision.claims),
      };
    } else {
      const nextAuthSecret = requireSecret(
        await readSessionSyncSecret(env, 'NEXTAUTH_SECRET', ctx, MIN_GRANT_SECRET_BYTES),
        MIN_GRANT_SECRET_BYTES
      );
      credential = await verifyCredential(token, nextAuthSecret, environment);
    }
    if (credential instanceof Response) {
      // `verifyCredential` answers 403 only through `unsupportedCredential`, so the public code
      // of the response body is `unsupported_credential`, not a gate-style `invalid_grant`.
      if (credential.status === 403) denial.code = 'unsupported_credential';
      return credential;
    }
    const accountDenied = await rateLimit(env.EXCHANGE_ACCOUNT_LIMITER, credential.userID);
    if (accountDenied) return accountDenied;

    const issued = principalSchema.safeParse({
      userID: credential.userID,
      tenant:
        body.organizationID === undefined
          ? { type: 'user', id: credential.userID }
          : { type: 'organization', id: body.organizationID },
    });
    if (!issued.success) {
      denial.code = 'unsupported_credential';
      return unsupportedCredential('Unsupported account identifier');
    }
    const metrics = requestMetrics(request);
    if (metrics) metrics.tenant = issued.data.tenant.type;

    const account = await timed(request, 'sqlMs', () =>
      checkAccount(
        getSessionSyncDb(env.HYPERDRIVE.connectionString),
        credential,
        body.organizationID,
        denial,
        true
      )
    );
    if (account.denied) return account.denied;

    const now = Math.floor(Date.now() / 1000);
    if (credential.expiresAt <= now) return invalidCredential();
    // Pre-cutover NativeSyncClient expects this exchange to answer a Worker sync grant it can
    // present to the mint routes; a direct UTS access token is never echoed back. The grant is
    // still bounded by the UTS credential's own expiry below, and the mint routes keep rejecting
    // direct UTS bearers.
    const grantSecret = requireSecret(
      await readSessionSyncSecret(env, 'SESSION_SYNC_SECRET', ctx, MIN_GRANT_SECRET_BYTES),
      MIN_GRANT_SECRET_BYTES
    );
    const exp = Math.min(now + GRANT_TTL_SECONDS, credential.expiresAt);
    const grant = await new SignJWT({
      version: GRANT_VERSION,
      tenant: issued.data.tenant,
      env: environment,
      ...(account.localSessionSync !== undefined && {
        localSessionSync: account.localSessionSync,
      }),
    })
      .setProtectedHeader({ alg: GRANT_ALGORITHM, typ: GRANT_TYPE })
      .setIssuer(GRANT_ISSUER)
      .setAudience(GRANT_AUDIENCE)
      .setSubject(issued.data.userID)
      .setIssuedAt(now)
      .setExpirationTime(exp)
      .sign(new TextEncoder().encode(grantSecret));

    observeUserAuth('session-sync', 'grants.exchange', credential.kind);
    return jsonResponse(
      {
        version: 1,
        token: grant,
        expiresAt: new Date(exp * 1000).toISOString(),
        tenant: issued.data.tenant,
        userID: issued.data.userID,
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    return unavailable('exchange', error);
  }
}

export type SyncCredential = {
  principal: Principal;
  expiresAt: number;
  localSessionSync?: GrantLocalSessionSync;
};

export type VerifiedLegacyGrant = { credential: SyncCredential; key: Uint8Array };

async function verifyGrantWithKey(
  token: string,
  env: AuthEnv,
  ctx?: SecretsExecutionContext
): Promise<VerifiedLegacyGrant | undefined> {
  const key = await syncSigningKey(env, ctx);
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, key, {
      algorithms: [GRANT_ALGORITHM],
      issuer: GRANT_ISSUER,
      audience: GRANT_AUDIENCE,
      requiredClaims: GRANT_REQUIRED_CLAIMS,
    }));
  } catch {
    return undefined;
  }
  const claims = grantClaims.safeParse(payload);
  if (
    !claims.success ||
    claims.data.iat > Math.floor(Date.now() / 1000) + AUTH_CLOCK_SKEW_SECONDS
  ) {
    return undefined;
  }
  if (claims.data.env !== env.ENVIRONMENT) return undefined;
  const bound = principalSchema.safeParse({ userID: claims.data.sub, tenant: claims.data.tenant });
  if (!bound.success) return undefined;
  return {
    key,
    credential: {
      principal: bound.data,
      expiresAt: claims.data.exp,
      ...(claims.data.localSessionSync !== undefined && {
        localSessionSync: claims.data.localSessionSync,
      }),
    },
  };
}

/** Validates a grant and exposes its deadline without accepting raw Kilo credentials. */
export async function verifyGrant(
  token: string,
  env: AuthEnv,
  ctx?: SecretsExecutionContext
): Promise<SyncCredential | undefined> {
  return (await verifyGrantWithKey(token, env, ctx))?.credential;
}

/**
 * The UTS route a token names. The organization claim is read before verification only to select
 * the route; the gate verifies the token and refuses a token bound to another organization.
 */
function utsRouteOf(token: string): { route: SessionSyncUserRoute; org?: string } {
  try {
    const claims = decodeJwt(token);
    const org = typeof claims.org === 'string' ? claims.org.toLowerCase() : undefined;
    return org === undefined ? { route: 'exchange' } : { route: 'organizationExchange', org };
  } catch {
    return { route: 'exchange' };
  }
}

/** A refused UTS credential answers the Worker's existing sync-grant error, never a raw gate body. */
function refusedCredential(response: Response): Response {
  if (response.status >= 500) {
    console.error('Session sync auth dependency failure', { operation: 'authorize' });
    return failure(503, 'auth_unavailable', 'Authentication is temporarily unavailable');
  }
  return failure(
    response.status === 403 ? 403 : 401,
    'invalid_grant',
    'The sync grant is invalid or expired'
  );
}

export async function verifyUtsCredential(
  token: string,
  env: AuthEnv,
  ctx: SecretsExecutionContext | undefined,
  gate: UtsUserGate<SessionSyncUserRoute>,
  localWrite = false
): Promise<SyncCredential | Response | undefined> {
  const environment = requireAuthEnvironment(env);
  if (environment instanceof Response) return environment;
  const { bearerEnv, waitUntil } = utsGateContext(env, environment, ctx);
  const { route, org } = utsRouteOf(token);
  try {
    const decision = await gate.decide(token, bearerEnv, route, waitUntil, org);
    if (decision.kind === 'refused') return refusedCredential(decision.response);
    if (decision.kind === 'legacy') return undefined;
    const tenant =
      decision.caller.org === null
        ? { type: 'user' as const, id: decision.caller.userId }
        : { type: 'organization' as const, id: decision.caller.org };
    const principal = principalSchema.safeParse({ userID: decision.caller.userId, tenant });
    if (!principal.success) return undefined;
    const denied = await authorizeUtsAccount(
      env,
      principal.data,
      utsAccountIdentity(decision.claims),
      localWrite
    );
    if (denied) return denied;
    observeUserAuth('session-sync', 'sessions.authorize', 'uts');
    return { principal: principal.data, expiresAt: decision.claims.exp };
  } catch (error) {
    return unavailable('authorize', error);
  }
}

/**
 * Verifies a sync credential: the Worker's own short-lived grant (legacy path) or a UTS access
 * token, verified live against the revocation feed. The two bearer families never fall back into
 * each other. `undefined` means the bearer is not a valid credential; a `Response` is the answer
 * to send (a refusal or an unavailable dependency).
 */
async function verifySyncToken(
  token: string,
  env: AuthEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<SessionSyncUserRoute> = sessionSyncUserGate,
  localWrite = false
): Promise<SyncCredential | Response | undefined> {
  if (userBearerFamily(token) === 'uts')
    return verifyUtsCredential(token, env, ctx, gate, localWrite);
  let credential: SyncCredential | undefined;
  try {
    credential = await verifyGrant(token, env, ctx);
  } catch (error) {
    return unavailable('authorize', error);
  }
  if (!credential || !localWrite || credential.principal.tenant.type !== 'organization')
    return credential;
  // Grants minted before this rollout omit the claim and expire within five minutes.
  if (credential.localSessionSync !== 'unavailable') {
    return (
      localWritePolicyDecision(
        credential.localSessionSync ?? DEFAULT_ORGANIZATION_LOCAL_SESSION_SYNC_POLICY
      ) ?? credential
    );
  }
  // A 503 tells the client to retry the write rather than re-exchange the grant; re-check live so
  // repairing a bad policy recovers on the next retry instead of failing for up to five minutes.
  try {
    const live = await readLocalSessionSyncPolicy(env, credential.principal.tenant.id);
    return localWritePolicyDecision(live) ?? credential;
  } catch (error) {
    console.error('Session sync auth dependency failure', {
      operation: 'authorize',
      errorClass: error instanceof Error ? error.name : typeof error,
    });
    return localWritePolicyDecision('unavailable');
  }
}

/**
 * Verifies a legacy sync grant once and returns both its credential and signing key. Direct UTS
 * bearers are refused before any revocation-feed, database, or rate-limiter work because a Worker
 * notification ticket can only be minted from a legacy grant.
 */
export async function authorizeLegacySyncGrant(
  request: Request,
  env: AuthEnv,
  ctx?: SecretsExecutionContext
): Promise<VerifiedLegacyGrant | Response> {
  const token = extractBearerToken(request.headers.get('Authorization'));
  if (!token) return failure(401, 'unauthenticated', 'A sync grant is required');
  const environment = requireAuthEnvironment(env);
  if (environment instanceof Response) return environment;
  if (userBearerFamily(token) === 'uts') {
    return failure(401, 'invalid_grant', 'A legacy sync grant is required');
  }
  let verified: VerifiedLegacyGrant | undefined;
  try {
    verified = await verifyGrantWithKey(token, env, ctx);
  } catch (error) {
    return unavailable('authorize', error);
  }
  return verified ?? failure(401, 'invalid_grant', 'The sync grant is invalid or expired');
}

/** Verifies the credential and retains its hard expiry for downstream delegation. */
export async function authorizeSyncCredential(
  request: Request,
  env: AuthEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<SessionSyncUserRoute> = sessionSyncUserGate,
  localWrite = false
): Promise<SyncCredential | Response> {
  const token = extractBearerToken(request.headers.get('Authorization'));
  if (!token) return failure(401, 'unauthenticated', 'A sync grant is required');
  const verified = await verifySyncToken(token, env, ctx, gate, localWrite);
  return verified ?? failure(401, 'invalid_grant', 'The sync grant is invalid or expired');
}

/** Verifies a sync credential. Raw Kilo credentials are never accepted here. */
export async function authorize(
  request: Request,
  env: AuthEnv,
  ctx?: SecretsExecutionContext,
  gate: UtsUserGate<SessionSyncUserRoute> = sessionSyncUserGate,
  localWrite = false
): Promise<Principal | Response> {
  const credential = await authorizeSyncCredential(request, env, ctx, gate, localWrite);
  return credential instanceof Response ? credential : credential.principal;
}

const transcriptClaims = z.object({
  sub: z.string(),
  sessionID: sessionIDSchema,
  organizationID: z.uuid().optional(),
  env: z.string().min(1),
  iat: numericDate,
  exp: numericDate,
});

/**
 * The principal one verified transcript claims payload names, after every bound the legacy
 * credential carries: the path session, this deployment's environment, the token TTL and a
 * not-yet-issued `iat`. `expiresChecked` is the legacy arm, whose `jwtVerify` already refused an
 * expired or over-aged token; the STS arm carries unsigned claims, so it repeats the expiry
 * bound here (inside the same clock-skew grace `jwtVerify` applies).
 */
function transcriptPrincipal(
  payload: unknown,
  env: AuthEnv,
  pathSession: string,
  expiresChecked: boolean
) {
  const claims = transcriptClaims.safeParse(payload);
  const now = Math.floor(Date.now() / 1000);
  let encodedSessionID: string;
  try {
    encodedSessionID = claims.success ? encodeURIComponent(claims.data.sessionID) : '';
  } catch {
    return invalidCredential('The session transcript credential is invalid or expired');
  }
  if (
    !claims.success ||
    encodedSessionID !== pathSession ||
    claims.data.env !== env.ENVIRONMENT ||
    claims.data.iat > now + AUTH_CLOCK_SKEW_SECONDS ||
    claims.data.exp - claims.data.iat > SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS ||
    (!expiresChecked && claims.data.exp <= now - AUTH_CLOCK_SKEW_SECONDS)
  ) {
    return invalidCredential('The session transcript credential is invalid or expired');
  }

  const { sub, organizationID } = claims.data;
  const principal = principalSchema.safeParse({
    userID: sub,
    tenant: organizationID
      ? { type: 'organization', id: organizationID }
      : { type: 'user', id: sub },
  });
  return principal.success ? principal.data : invalidCredential();
}

/**
 * A transcript read carries one of two credentials: the legacy `SessionTranscript <HS256 JWT>`
 * signed with the shared `NEXTAUTH_SECRET`, or an STS `Bearer` service token of the
 * `session-ingest` or `web` workload (`session-sync:transcript.read`) beside the claims header. The
 * claims header is the STS arm's marker: a `Bearer` without it is a human credential for the
 * next check, never a transcript read. Both arms run the same claims bounds.
 */
export async function authorizeTranscript(
  request: Request,
  env: AuthEnv,
  ctx?: SecretsExecutionContext
) {
  const prefix = `${SESSION_TRANSCRIPT_TOKEN_SCHEME} `;
  const authorization = request.headers.get('Authorization');
  const claimsHeader = request.headers.get(SESSION_TRANSCRIPT_CLAIMS_HEADER);
  const legacy = authorization?.startsWith(prefix) === true;
  if (!legacy && claimsHeader === null) return undefined;

  const path = new URL(request.url).pathname;
  const match = /^\/v1\/sessions\/([^/]+)(?:\/entities|\/blobs\/[a-f0-9]{64})?$/.exec(path);
  if (request.method !== 'GET' || !match) {
    return failure(403, 'transcript_read_only', 'Transcript credentials permit session reads only');
  }
  const pathSession = match[1];
  if (pathSession === undefined) return invalidCredential();

  if (!legacy) {
    // Both trusted workloads supply the principal; their bearers must stay server-side and unlogged.
    // SessionSyncDO still enforces session creator/tenant ownership on the declared principal below.
    // A claims header without an STS bearer proves nothing: refuse it here instead of letting a
    // later credential check answer for a header it never reads.
    if (!authorization?.startsWith('Bearer ')) {
      return invalidCredential('The session transcript credential is invalid or expired');
    }
    const refusal = await internalReceiver.admitSts(request, env, SESSION_TRANSCRIPT_ROUTE, {
      waitUntil: ctx === undefined ? () => {} : promise => ctx.waitUntil(Promise.resolve(promise)),
    });
    if (refusal !== null) return refusal;
    return transcriptPrincipal(
      claimsHeader === null ? null : decodeSessionTranscriptClaims(claimsHeader),
      env,
      pathSession,
      false
    );
  }

  let secret: string;
  try {
    secret = requireSecret(
      await readSessionSyncSecret(env, 'NEXTAUTH_SECRET', ctx, MIN_GRANT_SECRET_BYTES),
      MIN_GRANT_SECRET_BYTES
    );
  } catch (error) {
    return unavailable('authorize', error);
  }
  const verified = await jwtVerify(
    authorization.slice(prefix.length),
    new TextEncoder().encode(secret),
    {
      algorithms: ['HS256'],
      audience: SESSION_TRANSCRIPT_TOKEN_AUDIENCE,
      issuer: SESSION_TRANSCRIPT_TOKEN_ISSUER,
      maxTokenAge: SESSION_TRANSCRIPT_TOKEN_TTL_SECONDS,
      clockTolerance: AUTH_CLOCK_SKEW_SECONDS,
    }
  ).catch(() => undefined);
  return transcriptPrincipal(verified?.payload, env, pathSession, true);
}
