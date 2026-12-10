import type { PreviewCredential } from '../auth.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  RESOURCE_METADATA_PATH,
  createUtsUserGate,
  userBearerFamily,
  type UtsUserRoute,
} from '@kilocode/worker-uts-auth';
import {
  BOT_KEY_PREFIX,
  PAT_PREFIX,
  createVerifier,
  failureResponse,
  inspectBearerScope,
  type PatLookup,
  type Verifier,
  type VerifyFailure,
} from '@kilocode/verify';
import {
  SANDBOX_V1_SCOPES,
  UTS_ENDPOINTS,
  UTS_SANDBOX_PAT_LOOKUP_PATH,
  UtsPatLookupResultSchema,
  feedReaderSources,
  resourceOriginOf,
  utsScopeEntry,
  type FeedReaderBinding,
  type SandboxV1Scope,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { STS_UTS_SANDBOX_PAT_LOOKUP } from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { getWorkerDb } from '@kilocode/db/client';
import { hasEffectiveOrganizationAccess } from '@kilocode/worker-utils/organization-membership';
import type { HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import { decodeProtectedHeader } from 'jose';
import { admitsInteractiveOrganizationCredential } from '@kilocode/worker-utils/organization-sso';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { readCloudAgentNextSecret } from '../secrets.js';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';
import { V1Failure, forbidden, unauthorized } from './errors.js';
import type { V1RouteId } from './scopes.js';
import { scopesForRoute, V1_ENTITLEMENT_EXEMPT_ROUTES, V1_PUBLIC_ROUTE_IDS } from './scopes.js';
import type { V1Principal } from './admission.js';

// The static `SANDBOX_V1_ROUTE_SCOPES` table lives beside the route list in `scopes.ts`, the one
// module that also registers the routes, and is re-exported here as the spec names it.
export { SANDBOX_V1_ROUTE_SCOPES, V1_PUBLIC_ROUTE_IDS, V1_ROUTES } from './scopes.js';

/** The verified proof one `/v1` request carries into its handler. */
export type V1Auth = {
  principal: V1Principal;
  credential: 'access_token' | 'pat';
  previewCredential: PreviewCredential;
  scope: SandboxV1Scope;
  /**
   * A short-lived Worker-internal credential for this caller. It stays inside the Worker and is
   * used for the balance receiver and for chat metadata; it never reaches a sandbox or response.
   */
  token: string;
  /** Re-proves the credential against the live revocation state; used by long-lived streams. */
  revalidate: () => Promise<boolean>;
};

const AUDIENCE = 'cloud-agent-next';

function logRefusal(routeId: V1RouteId, reason: string, extra: Record<string, unknown> = {}): void {
  logControlDiagnostic(
    'cloud_agent_sandbox_v1_auth_refused',
    { route: routeId, reason, ...extra },
    'warn'
  );
}

function utsEnvironment(env: Env): UtsEnvironment | null {
  const value = env.ENVIRONMENT;
  return value === 'production' || value === 'staging' || value === 'development' ? value : null;
}

const authContext = new AsyncLocalStorage<{ env: Env; ctx?: HonoExecutionContext }>();

function currentFeed(): FeedReaderBinding {
  const feed = authContext.getStore()?.env.UTS_FEED;
  if (feed === undefined) throw new Error('UTS feed binding is missing');
  return feed;
}

// The verifier can keep its caches, but each RPC uses the current request's binding.
const requestFeed: FeedReaderBinding = {
  head: () => currentFeed().head(),
  list: hash => currentFeed().list(hash),
  bootstrap: () => currentFeed().bootstrap(),
  jwks: () => currentFeed().jwks(),
};

function feedEnv(env: Env): { environment: string | undefined; feed: Env['UTS_FEED'] } {
  return { environment: env.ENVIRONMENT, feed: env.UTS_FEED && requestFeed };
}

function waitFor(ctx: HonoExecutionContext | undefined) {
  return (work: Promise<unknown>) => {
    if (ctx === undefined) void work.catch(() => undefined);
    else ctx.waitUntil(work);
  };
}

type UserGate = ReturnType<typeof createUtsUserGate>;
const userGates = new Map<UtsEnvironment, UserGate>();

/**
 * One gate per environment. Its route keys pair each `/v1` capability with the two tenant
 * shapes, so the gate itself enforces that an organization-bound token cannot act on a personal
 * request and vice versa, and that an interactive token names a live session.
 */
function userGateFor(environment: UtsEnvironment): UserGate {
  const held = userGates.get(environment);
  if (held !== undefined) return held;
  const routes: Record<string, UtsUserRoute> = {};
  for (const scope of Object.values(SANDBOX_V1_SCOPES)) {
    routes[`${scope}|personal`] = { scope, requiresSession: true, org: 'forbidden' };
    routes[`${scope}|organization`] = { scope, requiresSession: true, org: 'required' };
  }
  const gate = createUtsUserGate({ audience: AUDIENCE, routes });
  userGates.set(environment, gate);
  return gate;
}

type PatVerifier = Verifier<true>;
const patVerifiers = new Map<UtsEnvironment, PatVerifier>();

/**
 * The Port B verifier. It is a dedicated `@kilocode/verify` instance with the `uts.pat` lookup
 * port: the actor's PAT is resolved only by `/internal/sandbox-pats/lookup`, authenticated with
 * the Cloud Agent workload's own STS token, and only for the three sandbox capabilities.
 */
function patVerifierFor(environment: UtsEnvironment): PatVerifier {
  const held = patVerifiers.get(environment);
  if (held !== undefined) return held;
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const sources = feedReaderSources(requestFeed);
  const lookup: PatLookup = async (hash, signal) => {
    const context = authContext.getStore();
    const caller = await readStsToken(context?.env.STS, STS_UTS_SANDBOX_PAT_LOOKUP, context?.ctx);
    if (caller.kind !== 'token') return { status: 'unavailable', retryAfterSeconds: 2 };
    const timeout = AbortSignal.timeout(4_500);
    const combined =
      typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await fetch(`${issuer}${UTS_SANDBOX_PAT_LOOKUP_PATH}`, {
        method: 'POST',
        redirect: 'manual',
        signal: combined,
        headers: {
          authorization: `Bearer ${caller.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ hash }),
      });
      const retry = Number(response.headers.get('retry-after') ?? '2');
      if (response.status === 429) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'rate_limited', retryAfterSeconds: Number.isFinite(retry) ? retry : 2 };
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'unavailable', retryAfterSeconds: 2 };
      }
      const parsed = UtsPatLookupResultSchema.safeParse(await response.json());
      return parsed.success ? parsed.data : { status: 'unavailable', retryAfterSeconds: 2 };
    } catch {
      return { status: 'unavailable', retryAfterSeconds: 2 };
    }
  };
  const origin = resourceOriginOf(environment, AUDIENCE);
  const verifier = createVerifier({
    audience: AUDIENCE,
    environment,
    ...(origin === null ? {} : { resourceMetadataUrl: `${origin}${RESOURCE_METADATA_PATH}` }),
    uts: {
      issuer,
      jwks: sources.jwks,
      revocation: sources.feed,
      bootstrap: sources.bootstrap,
      scopeRegistry: (audience, scope) => {
        const entry = utsScopeEntry(scope);
        return entry !== null && entry.audience === audience
          ? { requiresSession: entry.requiresSession, patEligible: entry.patEligible }
          : null;
      },
      pat: { lookup, workload: AUDIENCE },
    },
  });
  patVerifiers.set(environment, verifier);
  return verifier;
}

/** The client address of the request; a missing address refuses any PAT. */
function clientAddress(request: Request, environment: UtsEnvironment): string | null {
  const address = request.headers.get('cf-connecting-ip');
  if (address !== null && address.trim() !== '') return address.trim();
  if (environment === 'development') {
    // A local `wrangler dev` request is loopback; there is no platform address header.
    const host = new URL(request.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return '127.0.0.1';
  }
  return null;
}

function requestOrganization(request: Request): { orgId: string | null; invalid: boolean } {
  const raw = request.headers.get('x-kilocode-organizationid') ?? '';
  if (raw === '') return { orgId: null, invalid: false };
  const canonical = raw.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(canonical)
    ? { orgId: canonical, invalid: false }
    : { orgId: null, invalid: true };
}

async function requireOrganization(
  env: Env,
  routeId: V1RouteId,
  userId: string,
  orgId: string,
  credential?: { amr?: readonly string[]; org?: string; sso_org?: string }
): Promise<void> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString, { statement_timeout: 2_000 });
  const refusal = await (async () => {
    if (
      !(await hasEffectiveOrganizationAccess(db, { kiloUserId: userId, organizationId: orgId }))
    ) {
      return 'organization_not_admitted';
    }
    if (
      !(await admitsInteractiveOrganizationCredential(db, {
        organizationId: orgId,
        amr: credential?.amr,
        ...(credential?.org === undefined ? {} : { tokenOrganizationId: credential.org }),
        ...(credential?.sso_org === undefined ? {} : { ssoOrganizationId: credential.sso_org }),
      }))
    ) {
      return 'sso_required';
    }
    return null;
  })().catch(() => {
    throw new V1Failure(
      503,
      'organization_policy_unavailable',
      'Organization policy is unavailable',
      {
        retryable: true,
        retryAfterSeconds: 2,
      }
    );
  });
  if (refusal === null) return;
  logRefusal(routeId, refusal);
  throw forbidden(
    refusal,
    refusal === 'sso_required'
      ? 'The organization requires interactive SSO'
      : 'The token cannot act for this organization'
  );
}

async function revalidateOrganization(
  env: Env,
  routeId: V1RouteId,
  userId: string,
  orgId: string | null,
  credential?: { amr?: readonly string[]; org?: string; sso_org?: string }
): Promise<boolean> {
  if (orgId === null) return true;
  return requireOrganization(env, routeId, userId, orgId, credential).then(
    () => true,
    () => false
  );
}

async function workerTokenFor(
  env: Env,
  userId: string,
  orgId: string | null,
  expiresInSeconds: number,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext
): Promise<string> {
  const account = await findKiloUserPepper(env.HYPERDRIVE.connectionString, userId);
  if (!account || account.pepper === null) throw unauthorized('Invalid or expired token');
  if (account.blocked && !V1_ENTITLEMENT_EXEMPT_ROUTES.has(routeId)) {
    throw forbidden('account_blocked', 'The account cannot use sandbox compute');
  }
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret)
    throw new V1Failure(503, 'authentication_unavailable', 'Authentication unavailable', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  const signed = await signModernKiloToken({
    userId,
    pepper: account.pepper,
    secret,
    env: env.ENVIRONMENT,
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    tokenPurpose: 'human-api',
    credentialExchange: false,
    expiresInSeconds,
    now: new Date(),
    extra: {
      ...(orgId === null ? {} : { organizationId: orgId }),
      tokenSource: 'cloud-agent',
      runtimeAdmission: {
        source: 'user',
        authorizationUserId: userId,
        authorizationPepper: account.pepper,
      },
    },
  });
  return signed.token;
}

function refusalFor(failure: VerifyFailure, routeId: V1RouteId): V1Failure {
  logRefusal(routeId, failure.reason ?? 'verification_failed');
  if (failure.status === 503 || failure.status === 429) {
    const retry = Number(failure.headers['retry-after'] ?? '2');
    return new V1Failure(
      failure.status,
      failure.status === 429 ? 'authentication_rate_limited' : 'authentication_unavailable',
      failure.status === 429
        ? 'Too many authentication requests'
        : 'Authentication is temporarily unavailable',
      { retryable: true, retryAfterSeconds: Number.isFinite(retry) && retry > 0 ? retry : 2 }
    );
  }
  if (failure.status === 403) {
    return forbidden('insufficient_scope', 'The credential does not permit this route');
  }
  return unauthorized('Invalid or expired token');
}

/**
 * Port A: an interactive UTS access token. `inspectBearerScope` is only a hint that selects the
 * candidate scope; `@kilocode/verify` runs exactly once and enforces the signature, expiry,
 * revocation feed, session and exact scope.
 */
async function verifyInteractive(
  env: Env,
  routeId: V1RouteId,
  token: string,
  requestOrg: string | null,
  hint: string | null,
  ctx?: HonoExecutionContext
): Promise<V1Auth> {
  const environment = utsEnvironment(env);
  if (environment === null) {
    logRefusal(routeId, 'environment_unknown');
    throw unauthorized('Invalid or expired token');
  }
  const scopes = scopesForRoute(routeId);
  const candidate = hint !== null && scopes.includes(hint as SandboxV1Scope) ? hint : scopes[0];
  if (candidate === undefined) throw unauthorized('Invalid or expired token');
  const gate = userGateFor(environment);
  const waitUntil = waitFor(ctx);
  const decision = await gate.decide(
    token,
    feedEnv(env),
    `${candidate}|${requestOrg === null ? 'personal' : 'organization'}`,
    waitUntil,
    requestOrg ?? undefined
  );
  if (decision.kind === 'refused') {
    logRefusal(routeId, decision.reason);
    if (decision.reason === 'org_mismatch') {
      throw forbidden('org_mismatch', 'The token is bound to another organization');
    }
    if (decision.response.status >= 500) {
      throw new V1Failure(503, 'authentication_unavailable', 'Authentication is unavailable', {
        retryable: true,
        retryAfterSeconds: 2,
      });
    }
    throw decision.response.status === 403
      ? forbidden('insufficient_scope', 'The credential does not permit this route')
      : unauthorized('Invalid or expired token');
  }
  if (decision.kind !== 'uts') {
    logRefusal(routeId, 'caller_kind');
    throw unauthorized('Invalid or expired token');
  }
  const { userId, org } = decision.caller;
  const claims = decision.claims;
  if (org !== null) await requireOrganization(env, routeId, userId, org, claims);
  const remaining = claims.exp - Math.floor(Date.now() / 1000);
  if (remaining <= 0) throw unauthorized('Invalid or expired token');
  const workerToken = await workerTokenFor(env, userId, org, remaining, routeId, ctx);
  const { kid } = decodeProtectedHeader(token);
  if (typeof kid !== 'string') throw unauthorized('Invalid or expired token');
  const record = {
    sub: userId,
    sid: decision.caller.sessionId,
    issuedAt: claims.iat,
    kid,
  };
  return {
    principal: { userId, orgId: org },
    credential: 'access_token',
    previewCredential: {
      kind: 'access_token',
      sid: record.sid,
      kid,
      issuedAt: record.issuedAt,
      exp: claims.exp,
      amr: claims.amr,
    },
    scope: candidate as SandboxV1Scope,
    token: workerToken,
    revalidate: async () => {
      if (Math.floor(Date.now() / 1000) >= claims.exp) return false;
      const again = await authContext
        .run({ env, ctx }, () =>
          patVerifierFor(environment).checkUtsTokenRecord(record, { waitUntil, feed: 'refresh' })
        )
        .catch(() => null);
      return (
        again?.ok === true && (await revalidateOrganization(env, routeId, userId, org, claims))
      );
    },
  };
}

/**
 * Port B: a UTS personal access token. The dedicated verifier resolves the hash through the
 * sandbox-only lookup and checks the revocation feed, exact scope and organization policy.
 */
async function verifyPat(
  env: Env,
  request: Request,
  routeId: V1RouteId,
  requestOrg: string | null,
  ctx?: HonoExecutionContext
): Promise<V1Auth> {
  const environment = utsEnvironment(env);
  if (environment === null) {
    logRefusal(routeId, 'environment_unknown');
    throw unauthorized('Invalid or expired token');
  }
  const address = clientAddress(request, environment);
  if (address === null) {
    logRefusal(routeId, 'pat_client_address_missing');
    throw unauthorized('The request has no client address');
  }
  if (env.UTS_FEED === undefined) {
    throw new V1Failure(503, 'authentication_unavailable', 'Authentication is unavailable', {
      retryable: true,
      retryAfterSeconds: 2,
    });
  }
  const verifier = patVerifierFor(environment);
  const waitUntil = waitFor(ctx);
  const scopes = scopesForRoute(routeId);
  let last: VerifyFailure | null = null;
  for (const scope of scopes) {
    const result = await verifier.verify(
      request,
      { issuer: 'uts', scope },
      { waitUntil, clientAddress: address }
    );
    if (result.ok) {
      if (result.credential !== 'pat' || result.caller.kind !== 'pat') {
        logRefusal(routeId, 'caller_kind');
        throw unauthorized('Invalid or expired token');
      }
      const patOrg = result.caller.org;
      if (patOrg !== null && patOrg !== requestOrg) {
        logRefusal(routeId, 'org_mismatch');
        throw forbidden('org_mismatch', 'The token is bound to another organization');
      }
      if (requestOrg !== null) {
        await requireOrganization(env, routeId, result.caller.subject, requestOrg);
      }
      const remaining = Math.min(result.pat.expiresAt - Math.floor(Date.now() / 1000), 600);
      if (remaining <= 0) throw unauthorized('Invalid or expired token');
      const workerToken = await workerTokenFor(
        env,
        result.caller.subject,
        requestOrg,
        remaining,
        routeId,
        ctx
      );
      const { subject } = result.caller;
      const patId = result.pat.patId;
      return {
        principal: { userId: result.caller.subject, orgId: requestOrg },
        credential: 'pat',
        previewCredential: { kind: 'pat', patId, exp: result.pat.expiresAt },
        scope,
        token: workerToken,
        revalidate: async () => {
          if (Math.floor(Date.now() / 1000) >= result.pat.expiresAt) return false;
          const again = await authContext
            .run({ env, ctx }, () =>
              verifier.checkUtsPatRecord({ sub: subject, patId }, { waitUntil, feed: 'refresh' })
            )
            .catch(() => null);
          return (
            again?.ok === true && (await revalidateOrganization(env, routeId, subject, requestOrg))
          );
        },
      };
    }
    last = result;
    // A failure other than "another scope" ends the walk: a revoked, expired, blocked or
    // rate-limited PAT must not be retried against the next candidate.
    if (!(result.status === 403 && result.reason === 'scope_mismatch')) break;
  }
  throw last === null ? unauthorized('Invalid or expired token') : refusalFor(last, routeId);
}

/**
 * The `/v1` admission entry point. Returns `null` for a public route and throws a `V1Failure`
 * for every refusal. The returned caller is the only identity a handler reads.
 */
export async function authenticateV1(
  env: Env,
  request: Request,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext
): Promise<V1Auth | null> {
  if (V1_PUBLIC_ROUTE_IDS.has(routeId)) return null;
  const authorization = request.headers.get('authorization');
  if (authorization === null || authorization.trim() === '') {
    throw unauthorized();
  }
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (match === null) throw unauthorized('The credential is malformed');
  const token = match[1] ?? '';
  const { orgId: requestOrg, invalid } = requestOrganization(request);
  if (invalid) {
    logRefusal(routeId, 'invalid_organization_header');
    throw new V1Failure(400, 'invalid_organization', 'The organization id is not canonical');
  }

  if (token.startsWith(BOT_KEY_PREFIX)) {
    logRefusal(routeId, 'bot_key_not_supported');
    throw unauthorized('Organization bot keys are not accepted by the sandbox API');
  }
  if (token.startsWith(PAT_PREFIX)) {
    return await authContext.run({ env, ctx }, () =>
      verifyPat(env, request, routeId, requestOrg, ctx)
    );
  }
  if (userBearerFamily(token) !== 'uts') {
    logRefusal(routeId, 'legacy_token_refused');
    throw unauthorized('Only UTS access tokens and personal access tokens are accepted');
  }
  // `@kilocode/verify` parses the bearer once; the unverified scope only picks the candidate
  // from the route's own list, and the verifier still enforces the exact scope.
  const hint = inspectBearerScope(authorization)?.scopeHint ?? null;
  return await authContext.run({ env, ctx }, () =>
    verifyInteractive(env, routeId, token, requestOrg, hint, ctx)
  );
}

/** The public failure answer for a thrown `V1Failure`, with one structured event for a 5xx. */
export function v1FailureResponse(routeId: V1RouteId, failure: V1Failure): Response {
  if (failure.status >= 500) {
    logControlDiagnostic(
      failure.options.event ?? 'cloud_agent_sandbox_v1_failure',
      { route: routeId, code: failure.code, ...failure.options.fields },
      'error'
    );
  }
  return failure.response();
}

/** One credential's failure answer, keeping the RFC 6750 challenge the verifier built. */
export function verifierFailureResponse(failure: VerifyFailure): Response {
  return failureResponse(failure);
}

/** Recheck the verified credential that issued a single-use preview ticket. */
export async function revalidatePreviewCredential(
  env: Env,
  principal: V1Principal,
  credential: PreviewCredential,
  ctx?: HonoExecutionContext
): Promise<boolean> {
  const environment = utsEnvironment(env);
  if (environment === null || credential.exp <= Math.floor(Date.now() / 1000)) return false;
  const checked = await authContext.run({ env, ctx }, () => {
    const verifier = patVerifierFor(environment);
    const options = { waitUntil: waitFor(ctx), feed: 'refresh' as const };
    return credential.kind === 'pat'
      ? verifier.checkUtsPatRecord({ sub: principal.userId, patId: credential.patId }, options)
      : verifier.checkUtsTokenRecord({ sub: principal.userId, ...credential }, options);
  });
  if (!checked.ok && checked.status === 503) {
    throw new V1Failure(503, 'authentication_unavailable', 'Authentication is unavailable');
  }
  if (!checked.ok) return false;
  if (principal.orgId !== null) {
    await requireOrganization(
      env,
      'POST /v1/sandboxes/:id/previews',
      principal.userId,
      principal.orgId,
      credential.kind === 'access_token' ? { amr: credential.amr } : undefined
    );
  }
  return true;
}
