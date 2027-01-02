import type { PreviewCredential } from '../auth.js';
import {
  createUtsAuthGate,
  type UtsAuthDecision,
  type UtsAuthOrgDecision,
  type UtsAuthOrgProof,
  type UtsAuthRoute,
  type UserBearerEnv,
} from '@kilocode/worker-uts-auth';
import {
  SANDBOX_V1_SCOPES,
  UTS_ENDPOINTS,
  UTS_PAT_LOOKUP_PATH,
  UTS_PROTECTED_RESOURCE_METADATA_PATH,
  UtsPatLookupResultSchema,
  resourceOriginOf,
  type SandboxV1Scope,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { STS_UTS_PAT_LOOKUP } from '@kilocode/sts-contracts';
import { bearerChallengeHeader } from '@kilocode/sts-contracts/service-names';
import { readBoundedStream, withTimeoutSignal } from '@kilocode/worker-utils';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { getWorkerDb } from '@kilocode/db/client';
import { readOrganizationCredentialAccess } from '@kilocode/worker-utils/organization-sso';
import { interactiveSsoProof, patSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import type { HonoExecutionContext } from '@kilocode/worker-utils/sts-sender';
import { findKiloUserPepper } from '@kilocode/worker-utils/kilo-token-auth';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { CLOUD_AGENT_NEXT_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { stsBrokerProof, readCloudAgentNextSecret } from '../secrets.js';
import {
  logControlDiagnostic,
  sanitizeDiagnosticToken,
  type ControlDiagnosticFields,
} from '../sandbox-control/diagnostics.js';
import type { Env } from '../types.js';
import { cloudAgentFeedEnv } from '../uts/feed-auth.js';
import {
  V1Failure,
  authenticationUnavailable,
  forbidden,
  unauthorized,
  type V1ErrorOptions,
} from './errors.js';
import { verifyFactoryGrant, type FactoryGrant } from './factory-workflow.js';
import {
  FACTORY_WORKFLOW_ROUTES,
  V1_ENTITLEMENT_EXEMPT_ROUTES,
  V1_PUBLIC_ROUTE_IDS,
  V1_ROUTES,
  scopesForRoute,
  type V1RouteId,
} from './scopes.js';
import type { V1Principal } from './admission.js';
import {
  parseTraceContext,
  traceHeaders,
  type TraceContext,
} from '../../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/** The verified proof one `/v1` request carries into its handler. */
export type V1Auth = {
  principal: V1Principal;
  scope: SandboxV1Scope;
  /**
   * A short-lived Worker-internal credential for this caller. It stays inside the Worker and is
   * used for the balance receiver and for chat metadata; it never reaches a sandbox or response.
   */
  token: string;
  /**
   * Re-proves the credential against the live revocation state; used by long-lived streams.
   * Throws a 503 `V1Failure` when the check cannot run, distinct from a revoked credential.
   */
  revalidate: (signal?: AbortSignal) => Promise<boolean>;
} & (
  | { credential: 'access_token' | 'pat'; previewCredential: PreviewCredential; factory?: never }
  | {
      credential: 'workflow';
      previewCredential: { kind: 'workflow'; exp: number };
      factory: FactoryGrant;
    }
);

const AUDIENCE = 'cloud-agent-next';
/** Short bounded cache so repeated revalidation does not query Postgres on every check. */
export const ACCOUNT_REVALIDATION_CACHE_TTL_MS = 2_000;
export const ACCOUNT_REVALIDATION_CACHE_MAX_ENTRIES = 256;
export const ORG_REVALIDATION_CACHE_TTL_MS = 2_000;
export const ORG_REVALIDATION_CACHE_MAX_ENTRIES = 256;

type GateEnv = UserBearerEnv & {
  workerEnv: Env;
  ctx?: HonoExecutionContext;
  factory?: FactoryGrant;
  traceContext?: TraceContext;
};

function logRefusal(routeId: V1RouteId, reason: string, extra: Record<string, unknown> = {}): void {
  logControlDiagnostic(
    'cloud_agent_sandbox_v1_auth_refused',
    { route: routeId, reason, ...extra },
    'warn'
  );
}

function utsEnvironment(env: Env): UtsEnvironment | null {
  const value = env.ENVIRONMENT;
  return value === 'production' || value === 'development' ? value : null;
}

/** RFC 6750 challenge for a 401 refused after the auth gate, naming RFC 9728 metadata when served. */
export function v1InvalidTokenChallenge(env: Env): string {
  const environment = utsEnvironment(env);
  const resourceOrigin = environment === null ? null : resourceOriginOf(environment, AUDIENCE);
  let resourceMetadataUrl: string | null = null;
  if (resourceOrigin !== null && env.UTS_FEED !== undefined) {
    const url = new URL(resourceOrigin);
    const path = url.pathname === '/' ? '' : url.pathname;
    resourceMetadataUrl = `${url.origin}${UTS_PROTECTED_RESOURCE_METADATA_PATH}${path}`;
  }
  return bearerChallengeHeader({ error: 'invalid_token', resourceMetadataUrl });
}

function gateEnvOf(env: Env, ctx?: HonoExecutionContext, traceContext?: TraceContext): GateEnv {
  return {
    ...cloudAgentFeedEnv(env),
    workerEnv: env,
    ...(ctx === undefined ? {} : { ctx }),
    ...(traceContext === undefined ? {} : { traceContext }),
  };
}

function waitFor(ctx: HonoExecutionContext | undefined) {
  return (work: Promise<unknown>) => {
    if (ctx === undefined) void work.catch(() => undefined);
    else ctx.waitUntil(work);
  };
}

/** The client address of the request; a missing address refuses any PAT. */
function clientAddress(request: Request, environment: UtsEnvironment | null): string | null {
  const address = request.headers.get('cf-connecting-ip');
  if (address !== null && address.trim() !== '') return address.trim();
  if (environment === 'development') {
    // A local `wrangler dev` request is loopback; there is no platform address header.
    const host = new URL(request.url).hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return '127.0.0.1';
  }
  return null;
}

function toSsoProof(proof: Exclude<UtsAuthOrgProof, { kind: 'workflow' }>) {
  if (proof.kind === 'pat') {
    return patSsoProof({
      tokenOrganizationId: proof.tokenOrganizationId,
      workosOrganizationId: proof.ssoOrganizationId,
    });
  }
  return interactiveSsoProof({
    amr: proof.amr,
    tokenOrganizationId: proof.tokenOrganizationId,
    ...(proof.ssoOrganizationId === null ? {} : { workosOrganizationId: proof.ssoOrganizationId }),
  });
}

async function readLiveOrganizationAccess(
  gateEnv: GateEnv,
  input: { userId: string; orgId: string },
  proof: Exclude<UtsAuthOrgProof, { kind: 'workflow' }>
): Promise<UtsAuthOrgDecision> {
  const db = getWorkerDb(gateEnv.workerEnv.HYPERDRIVE.connectionString, {
    statement_timeout: 2_000,
  });
  return await readOrganizationCredentialAccess(db, {
    kiloUserId: input.userId,
    organizationId: input.orgId,
    proof: toSsoProof(proof),
  });
}

async function authorizeLiveOrganization(
  gateEnv: GateEnv,
  input: { userId: string; orgId: string; proof: UtsAuthOrgProof }
): Promise<UtsAuthOrgDecision> {
  try {
    if (input.proof.kind === 'workflow') {
      const { grantId, workload } = input.proof;
      if (workload !== 'factory') return 'not_member';
      const binding = await verifyFactoryGrant(
        gateEnv.workerEnv,
        {
          grantId,
          userId: input.userId,
          orgId: input.orgId,
        },
        gateEnv.ctx,
        gateEnv.traceContext
      );
      if (binding === null) return 'not_member';
      gateEnv.factory = { ...binding, grantId };
      return 'admitted';
    }
    return await readLiveOrganizationAccess(gateEnv, input, input.proof);
  } catch {
    return 'unavailable';
  }
}

async function authorizeOrganization(
  gateEnv: GateEnv,
  input: { userId: string; orgId: string; proof: UtsAuthOrgProof }
): Promise<UtsAuthOrgDecision> {
  if (input.proof.kind === 'workflow') {
    return authorizeLiveOrganization(gateEnv, input);
  }
  return authorizeCachedOrganization(gateEnv, input, { fresh: false, expiresAtMs: undefined });
}

type PatLookupFailureReason =
  | 'environment_invalid'
  | 'sts_token_unavailable'
  | 'http_rate_limited'
  | 'http_error'
  | 'body_cancel_failed'
  | 'response_body_missing'
  | 'response_body_too_large'
  | 'response_body_invalid_utf8'
  | 'invalid_json'
  | 'invalid_response_schema'
  | 'timeout'
  | 'aborted'
  | 'transport_error';

function logPatLookupFailure(
  reason: PatLookupFailureReason,
  fields: ControlDiagnosticFields = {}
): void {
  logControlDiagnostic('cloud_agent_sandbox_v1_pat_lookup_failed', { reason, ...fields }, 'warn');
}

function diagnosticErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  return error.name === '' ? 'unknown' : sanitizeDiagnosticToken(error.name);
}

function errorNamed(error: unknown, name: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'name' in error &&
    (error as { name?: unknown }).name === name
  );
}

function abortReason(signal: AbortSignal): 'timeout' | 'aborted' {
  return errorNamed(signal.reason, 'TimeoutError') ? 'timeout' : 'aborted';
}

async function cancelLookupResponseBody(response: Response): Promise<void> {
  const body = response.body;
  if (body === null || response.bodyUsed || body.locked) return;
  try {
    await body.cancel();
  } catch (error) {
    logPatLookupFailure('body_cancel_failed', {
      httpStatus: response.status,
      errorName: diagnosticErrorName(error),
    });
  }
}

async function lookupPatAtUts(
  gateEnv: GateEnv,
  hash: string,
  signal: AbortSignal
): Promise<unknown> {
  const environment = utsEnvironment(gateEnv.workerEnv);
  if (environment === null) {
    logPatLookupFailure('environment_invalid');
    return { status: 'unavailable', retryAfterSeconds: 2 };
  }
  const issuer = UTS_ENDPOINTS[environment].issuer;
  const lookupState: { aborted: boolean; abortReason: unknown } = {
    aborted: false,
    abortReason: undefined,
  };
  try {
    return await withTimeoutSignal(
      4_500,
      async combined => {
        if (combined.aborted) {
          const reason = abortReason(combined);
          logPatLookupFailure(reason, {
            errorName: diagnosticErrorName(combined.reason),
            aborted: true,
          });
          return { status: 'unavailable', retryAfterSeconds: 2 };
        }
        const caller = await readStsToken(gateEnv.workerEnv.STS, STS_UTS_PAT_LOOKUP, gateEnv.ctx, {
          brokerProof: stsBrokerProof(gateEnv.workerEnv),
          signal: combined,
        });
        if (combined.aborted) {
          logPatLookupFailure(abortReason(combined), {
            errorName: diagnosticErrorName(combined.reason),
            aborted: true,
          });
          return { status: 'unavailable', retryAfterSeconds: 2 };
        }
        if (caller.kind !== 'token') {
          logPatLookupFailure('sts_token_unavailable', {
            stsReason: caller.reason,
            deniedReason:
              caller.deniedReason === undefined
                ? undefined
                : sanitizeDiagnosticToken(caller.deniedReason),
            errorName:
              caller.errorName === undefined
                ? undefined
                : sanitizeDiagnosticToken(caller.errorName),
            retryAfterSeconds: caller.retryAfterSeconds,
            aborted: false,
          });
          return { status: 'unavailable', retryAfterSeconds: 2 };
        }
        const response = await fetch(`${issuer}${UTS_PAT_LOOKUP_PATH}`, {
          method: 'POST',
          redirect: 'manual',
          signal: combined,
          headers: {
            authorization: `Bearer ${caller.token}`,
            'content-type': 'application/json',
            accept: 'application/json',
            ...traceHeaders(gateEnv.traceContext),
          },
          body: JSON.stringify({ hash }),
        });
        const retry = Number(response.headers.get('retry-after') ?? '2');
        if (response.status === 429) {
          const retryAfterSeconds = Number.isFinite(retry) ? retry : 2;
          logPatLookupFailure('http_rate_limited', { httpStatus: 429, retryAfterSeconds });
          await cancelLookupResponseBody(response);
          return { status: 'rate_limited', retryAfterSeconds };
        }
        if (response.status !== 200) {
          logPatLookupFailure('http_error', { httpStatus: response.status });
          await cancelLookupResponseBody(response);
          return { status: 'unavailable', retryAfterSeconds: 2 };
        }
        let body: unknown;
        let bodyFailure: PatLookupFailureReason | undefined;
        try {
          if (response.body === null) {
            bodyFailure = 'response_body_missing';
            throw new SyntaxError('Response body is missing');
          }
          const read = await readBoundedStream(response.body, 64 * 1024);
          if (!read.ok) {
            bodyFailure = 'response_body_too_large';
            throw new SyntaxError('Response body is too large');
          }
          let text: string;
          try {
            text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes);
          } catch {
            bodyFailure = 'response_body_invalid_utf8';
            throw new SyntaxError('Response body is not valid UTF-8');
          }
          body = JSON.parse(text);
        } catch (error) {
          if (combined.aborted) {
            lookupState.aborted = true;
            lookupState.abortReason = combined.reason;
            throw error;
          }
          if (errorNamed(error, 'AbortError') || errorNamed(error, 'TimeoutError')) {
            throw error;
          }
          const reason =
            bodyFailure ?? (errorNamed(error, 'SyntaxError') ? 'invalid_json' : 'transport_error');
          logPatLookupFailure(reason, {
            httpStatus: response.status,
            errorName: diagnosticErrorName(error),
            aborted: false,
          });
          return { status: 'unavailable', retryAfterSeconds: 2 };
        } finally {
          await cancelLookupResponseBody(response);
        }
        const parsed = UtsPatLookupResultSchema.safeParse(body);
        if (!parsed.success) {
          logPatLookupFailure('invalid_response_schema', {
            httpStatus: response.status,
            issueCount: parsed.error.issues.length,
          });
          return { status: 'unavailable', retryAfterSeconds: 2 };
        }
        return parsed.data;
      },
      signal
    );
  } catch (error) {
    const reason: unknown = lookupState.abortReason;
    if (
      lookupState.aborted ||
      errorNamed(error, 'TimeoutError') ||
      errorNamed(error, 'AbortError') ||
      signal.aborted
    ) {
      const timedOut = errorNamed(reason, 'TimeoutError') || errorNamed(error, 'TimeoutError');
      logPatLookupFailure(timedOut ? 'timeout' : 'aborted', {
        errorName: diagnosticErrorName(error),
        aborted: true,
      });
    } else {
      logPatLookupFailure('transport_error', {
        errorName: diagnosticErrorName(error),
        aborted: false,
      });
    }
    return { status: 'unavailable', retryAfterSeconds: 2 };
  }
}

function buildRoutes(): Readonly<Record<V1RouteId, UtsAuthRoute>> {
  const routes = {} as Record<V1RouteId, UtsAuthRoute>;
  for (const definition of V1_ROUTES) {
    const allowed = scopesForRoute(definition.id);
    const [first, ...rest] = allowed;
    if (first === undefined) continue;
    routes[definition.id] = {
      scopes: [first, ...rest],
      tenant: 'personal_or_org',
      allowPat: true,
      ...(FACTORY_WORKFLOW_ROUTES.has(definition.id)
        ? { workflow: { workload: 'factory', scope: SANDBOX_V1_SCOPES.use } }
        : {}),
    };
  }
  return routes;
}

/**
 * Factory grants use the original SSO proof held by UTS, never an interactive session proof.
 */
const v1AuthGate = createUtsAuthGate<Readonly<Record<V1RouteId, UtsAuthRoute>>, GateEnv>({
  audience: AUDIENCE,
  routes: buildRoutes(),
  pat: {
    workload: AUDIENCE,
    lookup: lookupPatAtUts,
  },
  authorizeOrg: authorizeOrganization,
});

function v1FailureFromRefusal(
  routeId: V1RouteId,
  decision: Extract<UtsAuthDecision, { kind: 'refused' }>
): V1Failure {
  logRefusal(routeId, decision.reason);
  const wwwAuthenticate = decision.response.headers.get('www-authenticate');
  const refusalOptions = (options: V1ErrorOptions = {}): V1ErrorOptions => ({
    ...options,
    ...(wwwAuthenticate === null ? {} : { wwwAuthenticate }),
  });
  if (decision.status === 400 && decision.code === 'invalid_organization') {
    return new V1Failure(400, 'invalid_organization', 'The organization id is not canonical');
  }
  if (decision.status === 429) {
    return new V1Failure(429, 'authentication_rate_limited', 'Too many authentication requests', {
      retryable: true,
      retryAfterSeconds: decision.retryAfterSeconds ?? 2,
    });
  }
  if (decision.status >= 500) {
    if (decision.code === 'organization_policy_unavailable') {
      return new V1Failure(
        503,
        'organization_policy_unavailable',
        'Organization policy is unavailable',
        {
          retryable: true,
          retryAfterSeconds: decision.retryAfterSeconds ?? 2,
        }
      );
    }
    return authenticationUnavailable(decision.retryAfterSeconds ?? 2);
  }
  if (decision.status === 403) {
    if (decision.code === 'org_mismatch') {
      return new V1Failure(
        403,
        'org_mismatch',
        'The token is bound to another organization',
        refusalOptions()
      );
    }
    if (decision.code === 'sso_required') {
      return new V1Failure(
        403,
        'sso_required',
        'The organization requires interactive SSO',
        refusalOptions()
      );
    }
    if (decision.code === 'organization_not_admitted') {
      return new V1Failure(
        403,
        'organization_not_admitted',
        'The token cannot act for this organization',
        refusalOptions()
      );
    }
    return new V1Failure(
      403,
      'insufficient_scope',
      'The credential does not permit this route',
      refusalOptions()
    );
  }
  if (decision.reason === 'bot_key_not_supported') {
    return new V1Failure(
      401,
      'unauthorized',
      'Organization bot keys are not accepted by the sandbox API',
      refusalOptions()
    );
  }
  if (decision.reason === 'legacy_token_refused') {
    return new V1Failure(
      401,
      'unauthorized',
      'Only UTS access tokens and personal access tokens are accepted',
      refusalOptions()
    );
  }
  if (decision.reason === 'pat_client_address_missing') {
    return new V1Failure(
      401,
      'unauthorized',
      'The request has no client address',
      refusalOptions()
    );
  }
  if (decision.reason === 'malformed_authorization') {
    return new V1Failure(401, 'unauthorized', 'The credential is malformed', refusalOptions());
  }
  return new V1Failure(401, 'unauthorized', 'Invalid or expired token', refusalOptions());
}

async function workerTokenFor(
  env: Env,
  userId: string,
  orgId: string | null,
  expiresInSeconds: number,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext,
  factoryGrantId?: string
): Promise<string> {
  const account = await readCachedAccount(env, userId, ctx);
  if (account.status === 'missing') {
    throw unauthorized('Invalid or expired token', {
      wwwAuthenticate: v1InvalidTokenChallenge(env),
    });
  }
  if (account.status === 'blocked' && !V1_ENTITLEMENT_EXEMPT_ROUTES.has(routeId)) {
    throw forbidden('account_blocked', 'The account cannot use sandbox compute');
  }
  const secret = await readCloudAgentNextSecret(env, 'NEXTAUTH_SECRET', ctx).catch(() => null);
  if (!secret) throw authenticationUnavailable();
  const signed = await signModernKiloToken({
    userId,
    pepper: account.pepper,
    secret,
    env: env.ENVIRONMENT,
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    tokenPurpose: factoryGrantId === undefined ? 'human-api' : 'internal-service',
    credentialExchange: false,
    expiresInSeconds,
    now: new Date(),
    extra: {
      ...(orgId === null ? {} : { organizationId: orgId }),
      tokenSource: 'cloud-agent',
      runtimeAdmission: {
        source: factoryGrantId === undefined ? 'user' : 'automation',
        ...(factoryGrantId === undefined ? {} : { factoryGrantId }),
        authorizationUserId: userId,
        authorizationPepper: account.pepper,
      },
    },
  });
  return signed.token;
}

async function revalidateOrg(
  gateEnv: GateEnv,
  userId: string,
  orgId: string | null,
  proof: UtsAuthOrgProof
): Promise<boolean> {
  if (orgId === null) return true;
  const decision = await authorizeOrganization(gateEnv, { userId, orgId, proof });
  if (decision === 'unavailable') throw authenticationUnavailable();
  return decision === 'admitted';
}

export const REVALIDATION_INFLIGHT_TTL_MS = 20_000;
const REVALIDATION_INFLIGHT_MAX_ENTRIES = 512;
const REVALIDATION_INFLIGHT_SWEEP_INTERVAL_MS = 1_000;
const REVALIDATION_LOOKUP_MAX_KEYS = 256;

type ContextInflightEntry<T> = {
  key: string;
  promise: Promise<T>;
  createdAt: number;
};

/**
 * Coalesces in-flight lookups within one request execution context, since Cloudflare
 * Workers reject awaiting another request's I/O promise. Requests without a context
 * do not coalesce rather than risk sharing across execution contexts.
 *
 * The entry map is bounded and swept by age because workerd can cancel a request and
 * drop its promise continuation, skipping the cleanup in `finally`. Context identity is
 * held in a WeakMap so abandoned contexts are not retained.
 */
class ContextInflightLookups<T> {
  private readonly contextIds = new WeakMap<object, number>();
  private nextContextId = 1;
  private readonly entries = new Map<string, ContextInflightEntry<T>>();
  private nextSweepAt = 0;

  get(ctx: object | undefined, key: string): Promise<T> | undefined {
    if (ctx === undefined) return undefined;
    const now = Date.now();
    this.sweep(now);
    const entryKey = this.entryKey(ctx, key);
    const entry = this.entries.get(entryKey);
    if (entry === undefined) return undefined;
    if (now - entry.createdAt >= REVALIDATION_INFLIGHT_TTL_MS) {
      this.entries.delete(entryKey);
      return undefined;
    }
    return entry.promise;
  }

  set(ctx: object | undefined, key: string, promise: Promise<T>): void {
    if (ctx === undefined) return;
    const now = Date.now();
    this.sweep(now);
    const entryKey = this.entryKey(ctx, key);
    if (!this.entries.has(entryKey)) {
      while (this.entries.size >= REVALIDATION_INFLIGHT_MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value;
        if (oldest === undefined) break;
        this.entries.delete(oldest);
      }
    }
    this.entries.set(entryKey, { key, promise, createdAt: now });
    promise
      .finally(() => {
        if (this.entries.get(entryKey)?.promise !== promise) return;
        this.entries.delete(entryKey);
      })
      .catch(() => {});
  }

  deleteEverywhere(key: string): void {
    for (const [entryKey, entry] of this.entries) {
      if (entry.key === key) this.entries.delete(entryKey);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  private entryKey(ctx: object, key: string): string {
    let contextId = this.contextIds.get(ctx);
    if (contextId === undefined) {
      contextId = this.nextContextId;
      this.nextContextId += 1;
      this.contextIds.set(ctx, contextId);
    }
    return `${contextId}\0${key}`;
  }

  private sweep(now: number): void {
    if (now < this.nextSweepAt) return;
    this.nextSweepAt = now + REVALIDATION_INFLIGHT_SWEEP_INTERVAL_MS;
    for (const [entryKey, entry] of this.entries) {
      if (now - entry.createdAt >= REVALIDATION_INFLIGHT_TTL_MS) this.entries.delete(entryKey);
    }
  }
}

type LookupGeneration = { epoch: number; generation: number };

/**
 * Per-key lookup generations so a slower, older lookup cannot overwrite a newer cached
 * decision or repopulate a cache that was invalidated while it was in flight. The map is
 * bounded; overflowing it resets the map and advances the epoch to invalidate every token.
 */
class KeyedLookupGenerations {
  private readonly generations = new Map<string, number>();
  private nextGeneration = 0;
  private epoch = 0;

  begin(key: string): LookupGeneration {
    return this.record(key);
  }

  invalidate(key: string): void {
    this.record(key);
  }

  clear(): void {
    this.epoch += 1;
    this.generations.clear();
  }

  isCurrent(key: string, token: LookupGeneration): boolean {
    return token.epoch === this.epoch && this.generations.get(key) === token.generation;
  }

  private record(key: string): LookupGeneration {
    if (!this.generations.has(key) && this.generations.size >= REVALIDATION_LOOKUP_MAX_KEYS) {
      this.epoch += 1;
      this.generations.clear();
    }
    this.nextGeneration += 1;
    this.generations.set(key, this.nextGeneration);
    return { epoch: this.epoch, generation: this.nextGeneration };
  }
}

type CachedAccount = { status: 'missing' } | { status: 'ok' | 'blocked'; pepper: string };

type CachedAccountRevalidation = {
  result: CachedAccount;
  expiresAt: number;
};

const accountRevalidationCache = new Map<string, CachedAccountRevalidation>();
const accountRevalidationInflight = new ContextInflightLookups<CachedAccount>();
const accountRevalidationGenerations = new KeyedLookupGenerations();

export function clearAccountRevalidationCache(): void {
  accountRevalidationCache.clear();
  accountRevalidationInflight.clear();
  accountRevalidationGenerations.clear();
}

function accountRevalidationKey(env: Env, userId: string): string {
  return JSON.stringify([env.HYPERDRIVE.connectionString, userId]);
}

function readCachedAccountEntry(key: string): CachedAccount | undefined {
  const entry = accountRevalidationCache.get(key);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    accountRevalidationCache.delete(key);
    return undefined;
  }
  accountRevalidationCache.delete(key);
  accountRevalidationCache.set(key, entry);
  return entry.result;
}

function writeCachedAccount(key: string, result: CachedAccount): void {
  const now = Date.now();
  accountRevalidationCache.delete(key);
  while (accountRevalidationCache.size >= ACCOUNT_REVALIDATION_CACHE_MAX_ENTRIES) {
    const oldest = accountRevalidationCache.keys().next().value;
    if (oldest === undefined) break;
    accountRevalidationCache.delete(oldest);
  }
  accountRevalidationCache.set(key, {
    result,
    expiresAt: now + ACCOUNT_REVALIDATION_CACHE_TTL_MS,
  });
}

async function readCachedAccount(
  env: Env,
  userId: string,
  ctx?: HonoExecutionContext
): Promise<CachedAccount> {
  const key = accountRevalidationKey(env, userId);
  const cached = readCachedAccountEntry(key);
  if (cached !== undefined) return cached;
  const inflight = accountRevalidationInflight.get(ctx, key);
  if (inflight !== undefined) return inflight;
  const generation = accountRevalidationGenerations.begin(key);
  const lookup = (async (): Promise<CachedAccount> => {
    let account: Awaited<ReturnType<typeof findKiloUserPepper>>;
    try {
      account = await findKiloUserPepper(env.HYPERDRIVE.connectionString, userId);
    } catch {
      throw authenticationUnavailable();
    }
    const result: CachedAccount =
      !account || account.pepper === null
        ? { status: 'missing' }
        : { status: account.blocked ? 'blocked' : 'ok', pepper: account.pepper };
    if (accountRevalidationGenerations.isCurrent(key, generation)) {
      writeCachedAccount(key, result);
    }
    return result;
  })();
  accountRevalidationInflight.set(ctx, key, lookup);
  return lookup;
}

async function accountAllowsRevalidation(
  env: Env,
  userId: string,
  routeId: V1RouteId,
  ctx?: HonoExecutionContext
): Promise<boolean> {
  const account = await readCachedAccount(env, userId, ctx);
  return (
    account.status === 'ok' ||
    (account.status === 'blocked' && V1_ENTITLEMENT_EXEMPT_ROUTES.has(routeId))
  );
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
  const environment = utsEnvironment(env);
  const gateEnv = gateEnvOf(env, ctx, parseTraceContext(request.headers));
  const waitUntil = waitFor(ctx);
  const decision = await v1AuthGate.decide(
    {
      authorization: request.headers.get('authorization'),
      organizationHeader: request.headers.get('x-kilocode-organizationid'),
      clientAddress: clientAddress(request, environment),
    },
    routeId,
    gateEnv,
    waitUntil
  );
  if (decision.kind === 'refused') {
    throw v1FailureFromRefusal(routeId, decision);
  }

  const { userId, orgId } = decision.principal;
  const scope = decision.principal.scope as SandboxV1Scope;

  if (decision.credential === 'pat') {
    const remaining = Math.min(decision.pat.expiresAt - Math.floor(Date.now() / 1000), 600);
    if (remaining <= 0) {
      throw unauthorized('Invalid or expired token', {
        wwwAuthenticate: v1InvalidTokenChallenge(env),
      });
    }
    const workerToken = await workerTokenFor(env, userId, orgId, remaining, routeId, ctx);
    const patId = decision.pat.patId;
    const patProof: UtsAuthOrgProof = {
      kind: 'pat',
      tokenOrganizationId: orgId,
      ssoOrganizationId: decision.ssoOrg,
    };
    return {
      principal: { userId, orgId },
      credential: 'pat',
      previewCredential: {
        kind: 'pat',
        patId,
        exp: decision.pat.expiresAt,
        ...(decision.ssoOrg === null ? {} : { ssoOrg: decision.ssoOrg }),
      },
      scope,
      token: workerToken,
      revalidate: async () => {
        if (Math.floor(Date.now() / 1000) >= decision.pat.expiresAt) return false;
        let again: Awaited<ReturnType<typeof v1AuthGate.checkPatRecord>>;
        try {
          again = await v1AuthGate.checkPatRecord(
            { sub: userId, patId },
            gateEnv,
            waitUntil,
            'refresh'
          );
        } catch {
          throw authenticationUnavailable();
        }
        if (!again.ok) {
          if (again.status === 503) throw authenticationUnavailable();
          return false;
        }
        if (!(await revalidateOrg(gateEnv, userId, orgId, patProof))) return false;
        return accountAllowsRevalidation(env, userId, routeId, ctx);
      },
    };
  }

  const { claims, sessionId, kid } = decision;
  const factory = gateEnv.factory;
  const sid = factory?.grantId ?? sessionId;
  if (
    sid === null ||
    kid === undefined ||
    (claims.workflow_grant === true) !== (factory !== undefined)
  ) {
    throw unauthorized('Invalid or expired token', {
      wwwAuthenticate: v1InvalidTokenChallenge(env),
    });
  }
  const remaining = claims.exp - Math.floor(Date.now() / 1000);
  if (remaining <= 0) {
    throw unauthorized('Invalid or expired token', {
      wwwAuthenticate: v1InvalidTokenChallenge(env),
    });
  }
  const workerToken = await workerTokenFor(
    env,
    userId,
    orgId,
    remaining,
    routeId,
    ctx,
    factory?.grantId
  );
  const record = { sub: userId, sid, issuedAt: claims.iat, kid };
  const common = {
    principal: { userId, orgId },
    scope,
    token: workerToken,
    revalidate: async () => {
      if (Math.floor(Date.now() / 1000) >= claims.exp) return false;
      let again: Awaited<ReturnType<typeof v1AuthGate.checkTokenRecord>>;
      try {
        again = await v1AuthGate.checkTokenRecord(record, gateEnv, waitUntil, 'refresh');
      } catch {
        throw authenticationUnavailable();
      }
      if (!again.ok) {
        if (again.status === 503) throw authenticationUnavailable();
        return false;
      }
      if (factory !== undefined) {
        if (orgId === null) return false;
        const binding = await verifyFactoryGrant(
          env,
          { userId, orgId, grantId: sid },
          ctx,
          gateEnv.traceContext
        );
        return (
          binding !== null &&
          binding.activationVersion === factory.activationVersion &&
          binding.repository === factory.repository &&
          binding.workspaceId === factory.workspaceId &&
          binding.workflowId === factory.workflowId &&
          Math.floor(Date.now() / 1000) < claims.exp &&
          (await accountAllowsRevalidation(env, userId, routeId, ctx))
        );
      }
      if (
        !(await revalidateOrg(gateEnv, userId, orgId, {
          kind: 'interactive',
          amr: claims.amr,
          tokenOrganizationId: orgId,
          ssoOrganizationId: claims.sso_org ?? null,
        }))
      ) {
        return false;
      }
      return accountAllowsRevalidation(env, userId, routeId, ctx);
    },
  };
  if (factory !== undefined) {
    logControlDiagnostic('cloud_agent_sandbox_v1_workflow_admitted', {
      route: sanitizeDiagnosticToken(routeId),
      actor: 'factory',
    });
    return {
      ...common,
      credential: 'workflow',
      factory,
      previewCredential: { kind: 'workflow', exp: claims.exp },
    };
  }
  return {
    ...common,
    credential: 'access_token',
    previewCredential: {
      kind: 'access_token',
      sid,
      kid,
      issuedAt: claims.iat,
      exp: claims.exp,
      amr: claims.amr,
      ...(claims.org === undefined ? {} : { org: claims.org }),
      ...(claims.sso_org === undefined ? {} : { sso_org: claims.sso_org }),
    },
  };
}

type CachedOrgRevalidation = { expiresAt: number };

const orgRevalidationCache = new Map<string, CachedOrgRevalidation>();
const orgRevalidationInflight = new ContextInflightLookups<UtsAuthOrgDecision>();
const orgRevalidationGenerations = new KeyedLookupGenerations();

export function clearOrgRevalidationCache(): void {
  orgRevalidationGenerations.clear();
  orgRevalidationCache.clear();
  orgRevalidationInflight.clear();
}

function orgRevalidationProofKey(proof: UtsAuthOrgProof): readonly unknown[] {
  switch (proof.kind) {
    case 'pat':
      return ['pat', proof.tokenOrganizationId, proof.ssoOrganizationId];
    case 'interactive':
      return ['interactive', proof.amr ?? null, proof.tokenOrganizationId, proof.ssoOrganizationId];
    case 'workflow':
      return ['workflow', proof.grantId, proof.workload, proof.tokenOrganizationId];
  }
}

function orgRevalidationKey(
  gateEnv: GateEnv,
  userId: string,
  orgId: string,
  proof: UtsAuthOrgProof
): string {
  return JSON.stringify([
    gateEnv.workerEnv.HYPERDRIVE.connectionString,
    userId,
    orgId,
    orgRevalidationProofKey(proof),
  ]);
}

function readCachedOrgRevalidation(key: string, expiresAtMs: number): boolean {
  const entry = orgRevalidationCache.get(key);
  if (entry === undefined) return false;
  const now = Date.now();
  if (entry.expiresAt <= now || expiresAtMs <= now) {
    orgRevalidationCache.delete(key);
    return false;
  }
  orgRevalidationCache.delete(key);
  orgRevalidationCache.set(key, entry);
  return true;
}

function writeCachedOrgRevalidation(key: string, expiresAtMs: number | undefined): void {
  const now = Date.now();
  const expiresAt = Math.min(now + ORG_REVALIDATION_CACHE_TTL_MS, expiresAtMs ?? Infinity);
  orgRevalidationCache.delete(key);
  if (expiresAt <= now) return;
  while (orgRevalidationCache.size >= ORG_REVALIDATION_CACHE_MAX_ENTRIES) {
    const oldest = orgRevalidationCache.keys().next().value;
    if (oldest === undefined) break;
    orgRevalidationCache.delete(oldest);
  }
  orgRevalidationCache.set(key, { expiresAt });
}

async function authorizeCachedOrganization(
  gateEnv: GateEnv,
  input: { userId: string; orgId: string; proof: UtsAuthOrgProof },
  options: { fresh: boolean; expiresAtMs: number | undefined }
): Promise<UtsAuthOrgDecision> {
  const key = orgRevalidationKey(gateEnv, input.userId, input.orgId, input.proof);
  if (!options.fresh) {
    if (readCachedOrgRevalidation(key, options.expiresAtMs ?? Infinity)) return 'admitted';
    const inflight = orgRevalidationInflight.get(gateEnv.ctx, key);
    if (inflight !== undefined) return inflight;
  }
  const generation = orgRevalidationGenerations.begin(key);
  const lookup = (async (): Promise<UtsAuthOrgDecision> => {
    const decision = await authorizeLiveOrganization(gateEnv, input);
    if (decision !== 'admitted') {
      orgRevalidationCache.delete(key);
      // Any denial invalidates older in-flight lookups for this key across contexts so they
      // cannot repopulate admission after the denial.
      orgRevalidationGenerations.invalidate(key);
      orgRevalidationInflight.deleteEverywhere(key);
      return decision;
    }
    if (orgRevalidationGenerations.isCurrent(key, generation)) {
      writeCachedOrgRevalidation(key, options.expiresAtMs);
    }
    return decision;
  })();
  if (options.fresh) return lookup;
  orgRevalidationInflight.set(gateEnv.ctx, key, lookup);
  return lookup;
}

/** Recheck the verified credential that issued a single-use preview ticket. */
export async function revalidatePreviewCredential(
  env: Env,
  principal: V1Principal,
  credential: V1Auth['previewCredential'],
  ctx?: HonoExecutionContext,
  options?: { fresh?: boolean }
): Promise<boolean> {
  if (
    credential.kind === 'workflow' ||
    utsEnvironment(env) === null ||
    credential.exp <= Math.floor(Date.now() / 1000)
  ) {
    return false;
  }
  if (env.UTS_FEED === undefined) {
    throw authenticationUnavailable();
  }
  const fresh = options?.fresh !== false;
  const gateEnv = gateEnvOf(env, ctx);
  const waitUntil = waitFor(ctx);
  const checked =
    credential.kind === 'pat'
      ? await v1AuthGate.checkPatRecord(
          { sub: principal.userId, patId: credential.patId },
          gateEnv,
          waitUntil,
          fresh ? 'refresh' : undefined
        )
      : await v1AuthGate.checkTokenRecord(
          { sub: principal.userId, ...credential },
          gateEnv,
          waitUntil,
          fresh ? 'refresh' : undefined
        );
  if (!checked.ok && checked.status === 503) {
    throw authenticationUnavailable();
  }
  if (!checked.ok) return false;
  const account = await readCachedAccount(env, principal.userId, ctx);
  if (account.status === 'missing') return false;
  if (account.status === 'blocked') {
    throw forbidden('account_blocked', 'The account cannot use sandbox compute');
  }
  if (principal.orgId !== null) {
    const proof: UtsAuthOrgProof =
      credential.kind === 'pat'
        ? {
            kind: 'pat',
            tokenOrganizationId: principal.orgId,
            ssoOrganizationId: credential.ssoOrg ?? null,
          }
        : {
            kind: 'interactive',
            amr: credential.amr,
            tokenOrganizationId: credential.org?.toLowerCase() ?? null,
            ssoOrganizationId: credential.sso_org ?? null,
          };
    const orgDecision = await authorizeCachedOrganization(
      gateEnv,
      {
        userId: principal.userId,
        orgId: principal.orgId,
        proof,
      },
      { fresh, expiresAtMs: credential.exp * 1000 }
    );
    if (orgDecision === 'unavailable') {
      throw new V1Failure(
        503,
        'organization_policy_unavailable',
        'Organization policy is unavailable',
        { retryable: true, retryAfterSeconds: 2 }
      );
    }
    if (orgDecision !== 'admitted') {
      logRefusal(
        'POST /v1/sandboxes/:id/previews',
        orgDecision === 'sso_required' ? 'sso_required' : 'organization_not_admitted'
      );
      throw forbidden(
        orgDecision === 'sso_required' ? 'sso_required' : 'organization_not_admitted',
        orgDecision === 'sso_required'
          ? 'The organization requires interactive SSO'
          : 'The token cannot act for this organization'
      );
    }
  }
  return true;
}
