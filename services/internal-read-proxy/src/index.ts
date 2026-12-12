import {
  INTERNAL_READ_PROXY_KNOWN_SERVICES,
  INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  InternalReadProxyListRequestSchema,
  InternalReadProxyMintRequestSchema,
  InternalReadProxyRevokeRequestSchema,
  InternalReadProxyRevokeSubjectRequestSchema,
  InternalReadProxyTokenIdSchema,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  isInternalReadProxyServiceEnabled,
  type InternalReadProxyKnownService,
  type InternalReadProxyManageResult,
  type InternalReadProxyTokenSummary,
} from '@kilocode/sts-contracts';
import {
  UTS_STAFF_AUTHORIZATION_HEADER,
  disposeRpcResult,
  withRpcResult,
} from '@kilocode/uts-contracts';
import {
  createProxyVerifier,
  extractBearer,
  fetchWebEligibility,
  verifyManageRequest,
  verifyQueryAuthority,
  verifyStsWorkload,
  type AuthDeps,
} from './auth';
import { AuditDO } from './audit-do';
import { auditShardStub, readConfig, tokenLedgerStub, type Env, type ProxyConfig } from './env';
import { findRoute, type RouteDeps } from './routes';
import {
  buildQueryAuditEvent,
  jsonResponse,
  queryAuditShard,
  runAdmittedQuery,
  type ConfirmDispatchResult,
} from './query-execution';
import {
  TokenLedgerDO,
  sha256Hex,
  type AdmitExecutionOutcome,
  type AdmitWorkloadExecutionOutcome,
  type AuthenticateTokenOutcome,
} from './token-ledger';
import { readBoundedBody } from './upstream';

export { AuditDO, TokenLedgerDO };

export type HandlerDeps = RouteDeps & {
  authDeps?: (env: Env, config: ProxyConfig) => AuthDeps | null;
  nowMs?: () => number;
};

const REQUEST_BODY_READ_TIMEOUT_MS = 10_000;
const REQUEST_BODY_READ_FAILURES = {
  too_large: { status: 413, message: 'request body too large' },
  timeout: { status: 408, message: 'request body read timed out' },
  failed: { status: 400, message: 'failed to read request body' },
} as const;
const LEDGER_UNAVAILABLE: InternalReadProxyManageResult = {
  status: 'unavailable',
  retryAfterSeconds: 10,
};

/** The retryable 503 every ledger-admission failure answers; admission is never retried here. */
function unavailable503(): Response {
  return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
}

/**
 * One DO call with its workerd RPC result disposed: the returned copy is plain data, so no
 * caller keeps the callee's RPC context open. A rejection disposes nothing (no result arrived).
 */
async function plainRpc<T extends object | null>(pending: Promise<T>): Promise<T> {
  const result = await pending;
  return withRpcResult(result, () => (result === null ? result : { ...result }));
}

function manageResponse(result: InternalReadProxyManageResult): Response {
  return jsonResponse(
    result,
    manageHttpStatus(result),
    result.status === 'unavailable' ? result.retryAfterSeconds : undefined
  );
}

function manageHttpStatus(result: InternalReadProxyManageResult): number {
  switch (result.status) {
    case 'minted':
      return 201;
    case 'listed':
    case 'revoked':
      return 200;
    case 'invalid_request':
      return 400;
    case 'identity_rejected':
      return 401;
    case 'step_up_required':
    case 'forbidden':
      return 403;
    case 'not_found':
      return 404;
    case 'limit_reached':
      return 409;
    case 'not_configured':
    case 'unavailable':
      return 503;
  }
}

function invalidRequest(message: string, status = 400): Response {
  return jsonResponse({ status: 'invalid_request', message }, status);
}

/** Management routes answered with dual staff auth. */
const MANAGE_PATHS: ReadonlySet<string> = new Set([
  INTERNAL_READ_PROXY_PATHS.tokensMint,
  INTERNAL_READ_PROXY_PATHS.tokensList,
  INTERNAL_READ_PROXY_PATHS.tokensRevoke,
]);

async function readBoundedJson(
  request: Request
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 408 | 413; message: string }> {
  const read = await readBoundedBody(
    request,
    INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
    Date.now() + REQUEST_BODY_READ_TIMEOUT_MS
  );
  if (!read.ok) return { ok: false, ...REQUEST_BODY_READ_FAILURES[read.kind] };
  const text = new TextDecoder().decode(read.bytes).trim();
  if (text.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: 'invalid JSON body' };
  }
}

/** The ledgers a management call targets: the named service, or every known service. */
function targetServices(
  service: InternalReadProxyKnownService | undefined
): readonly InternalReadProxyKnownService[] {
  return service === undefined ? INTERNAL_READ_PROXY_KNOWN_SERVICES : [service];
}

/**
 * Calls one ledger per service in parallel. `null` when any call throws, so a fan-out never
 * reports a partial answer as complete.
 */
async function fanOutLedgers<T>(
  services: readonly InternalReadProxyKnownService[],
  call: (service: InternalReadProxyKnownService) => Promise<T>
): Promise<T[] | null> {
  const settled = await Promise.allSettled(services.map(call));
  const values: T[] = [];
  for (const outcome of settled) {
    if (outcome.status === 'rejected') return null;
    values.push(outcome.value);
  }
  return values;
}

/** Sums `revokedCount` across ledgers; any ledger that throws or refuses fails the whole call. */
function sumRevoked(
  results: InternalReadProxyManageResult[] | null
): InternalReadProxyManageResult {
  if (results === null) return LEDGER_UNAVAILABLE;
  let revokedCount = 0;
  for (const result of results) {
    // An `operation_id_conflict` refusal stays a refusal; anything else fails closed as 503.
    if (result.status !== 'revoked') {
      return result.status === 'forbidden' ? result : LEDGER_UNAVAILABLE;
    }
    revokedCount += result.revokedCount;
  }
  return { status: 'revoked', revokedCount };
}

function defaultAuthDeps(env: Env, config: ProxyConfig): AuthDeps | null {
  const verifier = createProxyVerifier(env, config);
  if (verifier === null) return null;
  return {
    verifier,
    checkWebEligibility: async (subject, waitUntil, signal) =>
      await fetchWebEligibility(env, config, subject, waitUntil, fetch, signal),
  };
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: HandlerDeps = {}
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'GET' && url.pathname === '/health') {
    return jsonResponse({ status: 'ok' }, 200);
  }
  if (request.method !== 'POST') {
    return invalidRequest('method not allowed', 405);
  }

  const config = readConfig(env);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const authDeps = (deps.authDeps ?? defaultAuthDeps)(env, config);
  if (authDeps === null) {
    return jsonResponse({ status: 'not_configured' }, 503, 30);
  }
  // Apply per-IP rate limiting to all routes. Give `subjectsRevoke` its own bucket so query or
  // management traffic on a shared egress IP cannot starve offboarding revocations, and return
  // retryable 503 `unavailable` on management and revoke routes so callers retry safely.
  if (env.REQUEST_RATE_LIMITER !== undefined) {
    const ip = request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
    const isManageRoute = MANAGE_PATHS.has(url.pathname);
    const isRevokeRoute = url.pathname === INTERNAL_READ_PROXY_PATHS.subjectsRevoke;
    const limitKey = isRevokeRoute ? `irp:revoke:${ip}` : `irp:${ip}`;
    let allowed = false;
    try {
      const limit = await env.REQUEST_RATE_LIMITER.limit({ key: limitKey });
      allowed = limit.success;
    } catch {
      return isManageRoute
        ? manageResponse({ status: 'unavailable', retryAfterSeconds: 10 })
        : jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
    }
    if (!allowed) {
      if (isManageRoute) {
        return manageResponse({ status: 'unavailable', retryAfterSeconds: 10 });
      }
      if (isRevokeRoute) {
        return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
      }
      return jsonResponse({ status: 'rate_limited', retryAfterSeconds: 10 }, 429, 10);
    }
  }
  // --- Management endpoints (dual auth: Web STS workload token + UTS passkey staff token) ---
  if (MANAGE_PATHS.has(url.pathname)) {
    if (
      extractBearer(request, 'authorization') === null ||
      extractBearer(request, UTS_STAFF_AUTHORIZATION_HEADER) === null
    ) {
      return manageResponse({ status: 'identity_rejected' });
    }
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return invalidRequest(bodyRead.message, bodyRead.status);
    }
    const auth = await verifyManageRequest(request, authDeps.verifier, waitUntil);
    if (!auth.ok) {
      const body: InternalReadProxyManageResult =
        auth.kind === 'unavailable'
          ? { status: 'unavailable', retryAfterSeconds: auth.retryAfterSeconds ?? 15 }
          : { status: auth.kind };
      return jsonResponse(body, manageHttpStatus(body), auth.retryAfterSeconds);
    }
    const subject = auth.staff.sub;
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensMint) {
      const parsed = InternalReadProxyMintRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return invalidRequest('invalid mint request');
      }
      if (!isInternalReadProxyServiceEnabled(parsed.data.service)) {
        return manageResponse({ status: 'forbidden', reason: 'service_not_enabled' });
      }
      const eligibility = await authDeps.checkWebEligibility(subject, waitUntil);
      if (!eligibility.ok) {
        const retryAfterSeconds = eligibility.retryAfterSeconds ?? 15;
        return jsonResponse({ status: 'unavailable', retryAfterSeconds }, 503, retryAfterSeconds);
      }
      const denyReason =
        eligibility.response.status !== 'eligible'
          ? eligibility.response.reason
          : eligibility.response.permissionGeneration !== parsed.data.permissionGeneration
            ? 'stale_permission_generation'
            : null;
      if (denyReason !== null) {
        try {
          const denied = await plainRpc(
            tokenLedgerStub(env, config, parsed.data.service).denyMint({
              subject,
              service: parsed.data.service,
              reason: denyReason,
            })
          );
          return manageResponse(denied);
        } catch {
          return manageResponse(LEDGER_UNAVAILABLE);
        }
      }
      try {
        const res = await plainRpc(
          tokenLedgerStub(env, config, parsed.data.service).mint({
            subject,

            service: parsed.data.service,
            name: parsed.data.name,
            ttlDays: parsed.data.ttlDays,
            permissionGeneration: parsed.data.permissionGeneration,
            ...(parsed.data.allowedBuckets === undefined
              ? {}
              : { allowedBuckets: parsed.data.allowedBuckets }),
          })
        );
        return manageResponse(res);
      } catch {
        return manageResponse(LEDGER_UNAVAILABLE);
      }
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensList) {
      const parsed = InternalReadProxyListRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return invalidRequest('invalid list request');
      }
      const results = await fanOutLedgers(
        targetServices(parsed.data.service),
        async (service): Promise<InternalReadProxyManageResult> =>
          await plainRpc(tokenLedgerStub(env, config, service).list({ subject, service }))
      );
      if (results === null) return manageResponse(LEDGER_UNAVAILABLE);
      const tokens: InternalReadProxyTokenSummary[] = [];
      for (const result of results) {
        if (result.status !== 'listed') return manageResponse(result);
        tokens.push(...result.tokens);
      }
      tokens.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return manageResponse({ status: 'listed', tokens });
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensRevoke) {
      const parsed = InternalReadProxyRevokeRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return invalidRequest('invalid revoke request');
      }
      const { tokenId } = parsed.data;
      // A token lives in exactly one service's ledger: the first ledger that knows it answers. A
      // failing ledger does not stop the search, but `not_found` is only certain when none failed.
      const results = await Promise.all(
        targetServices(parsed.data.service).map(
          async (service): Promise<InternalReadProxyManageResult | null> => {
            try {
              return await plainRpc(
                tokenLedgerStub(env, config, service).revoke({
                  subject,
                  tokenId,
                  service,
                })
              );
            } catch {
              return null;
            }
          }
        )
      );
      let anyUnavailable = false;
      for (const res of results) {
        if (res === null) {
          anyUnavailable = true;
          continue;
        }
        if (res.status !== 'not_found') return manageResponse(res);
      }
      return manageResponse(anyUnavailable ? LEDGER_UNAVAILABLE : { status: 'not_found' });
    }
  }

  // --- Demotion / offboarding revocation hook (Web STS workload token only) ---
  if (url.pathname === INTERNAL_READ_PROXY_PATHS.subjectsRevoke) {
    if (extractBearer(request, 'authorization') === null) {
      return manageResponse({ status: 'identity_rejected' });
    }
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return invalidRequest(bodyRead.message, bodyRead.status);
    }
    const auth = await verifyStsWorkload(
      request,
      STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope,
      'web',
      authDeps.verifier,
      waitUntil
    );
    if (!auth.ok) {
      const body: InternalReadProxyManageResult =
        auth.kind === 'unavailable'
          ? { status: 'unavailable', retryAfterSeconds: auth.retryAfterSeconds ?? 15 }
          : { status: 'identity_rejected' };
      return jsonResponse(body, manageHttpStatus(body), auth.retryAfterSeconds);
    }
    const parsed = InternalReadProxyRevokeSubjectRequestSchema.safeParse(bodyRead.value);
    if (!parsed.success) {
      return invalidRequest('invalid revoke-subject request');
    }
    // Raise the generation floor in every known ledger, enabled or not, so no service keeps a
    // live token or accepts a stale mint. Each ledger replays `operationId` idempotently, so a
    // 503 after a partial fan-out is safe for Web's outbox to retry.
    const results = await fanOutLedgers(
      INTERNAL_READ_PROXY_KNOWN_SERVICES,
      async (service): Promise<InternalReadProxyManageResult> =>
        await plainRpc(tokenLedgerStub(env, config, service).revokeSubject(service, parsed.data))
    );
    return manageResponse(sumRevoked(results));
  }

  // --- Data-plane routes (`Bearer kilo_irp_<service>_...`, or an STS workload JWT on Sentry) ---
  const route = findRoute(url.pathname);
  if (route !== undefined && isInternalReadProxyServiceEnabled(route.service)) {
    const { service, operation } = route;
    const rawToken = extractBearer(request, 'authorization');
    // STS workload branch: a bearer without the `kilo_irp_` prefix reaches workload verification
    // only on a Sentry route. Any other route refuses before the body is read, before the
    // verifier runs, and before any ledger or upstream call.
    if (rawToken !== null && !rawToken.startsWith(INTERNAL_READ_PROXY_TOKEN_PREFIX)) {
      if (service !== 'sentry') {
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      const workloadBodyRead = await readBoundedJson(request);
      if (!workloadBodyRead.ok) {
        return invalidRequest(workloadBodyRead.message, workloadBodyRead.status);
      }
      const workloadRouteRequest = route.parse(workloadBodyRead.value);
      if (workloadRouteRequest === null) {
        return invalidRequest(route.invalidBodyMessage);
      }
      const workloadAuth = await verifyStsWorkload(
        request,
        STS_INTERNAL_READ_PROXY_SENTRY_READ.scope,
        'kwf-janitor-sentry',
        authDeps.verifier,
        waitUntil
      );
      if (!workloadAuth.ok) {
        return workloadAuth.kind === 'unavailable'
          ? jsonResponse(
              { status: 'unavailable', retryAfterSeconds: workloadAuth.retryAfterSeconds ?? 15 },
              503,
              workloadAuth.retryAfterSeconds ?? 15
            )
          : jsonResponse({ status: 'unauthorized' }, 401);
      }
      const workloadJti = InternalReadProxyTokenIdSchema.safeParse(workloadAuth.jti);
      if (!workloadJti.success) {
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      const workloadTokenId = workloadJti.data;
      const workloadLedger = tokenLedgerStub(env, config, 'sentry');
      const workloadNowMs = deps.nowMs?.();
      let workloadAdmission: AdmitWorkloadExecutionOutcome;
      try {
        workloadAdmission = await plainRpc(
          workloadLedger.admitWorkloadExecution({
            workload: workloadAuth.workload,
            service: 'sentry',
            ...(workloadNowMs === undefined ? {} : { nowMs: workloadNowMs }),
          })
        );
      } catch {
        return unavailable503();
      }
      if (workloadAdmission.status === 'rate_limited') {
        return jsonResponse(workloadAdmission, 429, workloadAdmission.retryAfterSeconds);
      }
      const workloadShard = queryAuditShard(workloadTokenId);
      const workloadAuditDo = auditShardStub(env, config, workloadShard);
      const confirmWorkloadDispatch = async (): Promise<ConfirmDispatchResult> =>
        Date.now() >= workloadAuth.expiresAtMs ? { status: 'expired' } : { status: 'ok' };
      return await runAdmittedQuery({
        config,
        env,
        deps,
        waitUntil,
        routeRequest: workloadRouteRequest,
        service,
        operation,
        actor: { kind: 'workload', id: workloadAuth.workload },
        auditTokenId: workloadTokenId,
        principal: { kind: 'workload', workload: workloadAuth.workload },
        lease: workloadAdmission,
        confirmDispatch: confirmWorkloadDispatch,
        reconfirmDispatch: confirmWorkloadDispatch,
        recordAudit: async event => {
          disposeRpcResult(await workloadAuditDo.record(workloadShard, event));
        },
        releaseLease: async () => {
          await workloadLedger.releaseWorkloadLease({
            workload: workloadAuth.workload,
            leaseId: workloadAdmission.leaseId,
          });
        },
      });
    }
    if (
      rawToken === null ||
      !INTERNAL_READ_PROXY_TOKEN_PATTERN.test(rawToken) ||
      !rawToken.startsWith(`${INTERNAL_READ_PROXY_TOKEN_PREFIX}${service}_`)
    ) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    // Read and validate the bounded request body BEFORE checking ledger/feed/eligibility so a
    // slow-dripped body cannot hold a stale authorization decision past revocation or demotion.
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return invalidRequest(bodyRead.message, bodyRead.status);
    }
    const routeRequest = route.parse(bodyRead.value);
    if (routeRequest === null) {
      return invalidRequest(route.invalidBodyMessage);
    }

    const tokenHash = await sha256Hex(rawToken);
    const ledger = tokenLedgerStub(env, config, service);
    const nowMs = deps.nowMs?.();
    let authToken: AuthenticateTokenOutcome;
    try {
      authToken = await plainRpc(
        ledger.authenticateAndConsumeRate({
          tokenHash,
          service,
          ...(nowMs === undefined ? {} : { nowMs }),
        })
      );
    } catch {
      return unavailable503();
    }
    if (authToken.status === 'unauthorized') {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    if (authToken.status === 'rate_limited') {
      return jsonResponse(authToken, 429, authToken.retryAfterSeconds);
    }
    const shard = queryAuditShard(authToken.tokenId);
    const auditDo = auditShardStub(env, config, shard);
    // Consumer-first `attemptId` rollout: contracts already accept the optional field so
    // `audit-relay` learns it first; producer emission lands in a follow-up once `audit-relay`
    // is live, so mixed-version deploys never quarantine query audits.
    const authority = await verifyQueryAuthority(
      {
        subject: authToken.subject,
        tokenId: authToken.tokenId,
        permissionGeneration: authToken.permissionGeneration,
        createdAtMs: authToken.createdAt,
      },
      authDeps,
      waitUntil
    );
    if (!authority.ok) {
      if (authority.kind === 'unavailable') {
        return jsonResponse(
          { status: 'unavailable', retryAfterSeconds: authority.retryAfterSeconds ?? 10 },
          503,
          authority.retryAfterSeconds ?? 10
        );
      }
      if (authority.kind === 'forbidden' && authority.reason === 'revoked_session') {
        // Persist permanent token revocation in TokenLedgerDO before the 70-minute UTS feed entry ages out.
        // Never permanently revoke on `account_blocked` here because a stale isolate snapshot could
        // race a freshly minted post-unblock token; Web's block path owns durable generation revocation.
        await plainRpc(
          ledger.revokeTokenFromFeed({
            tokenId: authToken.tokenId,
            service,
            reason: 'revoked_session',
            ...(nowMs === undefined ? {} : { nowMs }),
          })
        ).catch(() => undefined);
      }
      await plainRpc(
        auditDo.record(
          shard,
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.denied',
            'denied',
            { kind: 'user', id: authToken.subject },
            {
              service,
              tokenId: authToken.tokenId,
              operation,
              reason: authority.reason ?? authority.kind,
            }
          )
        )
      ).catch(() => undefined);
      const body =
        authority.kind === 'forbidden'
          ? { status: 'forbidden', reason: authority.reason ?? 'forbidden' }
          : { status: 'unauthorized' };
      return jsonResponse(body, authority.kind === 'forbidden' ? 403 : 401);
    }
    // Atomic admission runs BEFORE backend connect so denied/stale/rate-limited requests never
    // resolve STS secrets or touch Hyperdrive, and feed watermarks advance on every verified call.
    let admission: AdmitExecutionOutcome;
    try {
      admission = await plainRpc(
        ledger.admitExecution({
          tokenId: authToken.tokenId,
          subject: authToken.subject,
          service,
          verifiedPermissionGeneration: authority.permissionGeneration,
          ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
          ...(nowMs === undefined ? {} : { nowMs }),
        })
      );
    } catch {
      return unavailable503();
    }
    if (admission.status === 'rate_limited') {
      return jsonResponse(admission, 429, admission.retryAfterSeconds);
    }
    if (admission.status !== 'acquired') {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    const lease = admission;
    const confirmInput = {
      tokenId: authToken.tokenId,
      subject: authToken.subject,
      service,
      leaseId: lease.leaseId,
      permissionGeneration: authToken.permissionGeneration,
      ...(nowMs === undefined ? {} : { nowMs }),
    };
    return await runAdmittedQuery({
      config,
      env,
      deps,
      waitUntil,
      routeRequest,
      service,
      operation,
      actor: { kind: 'user', id: authToken.subject },
      auditTokenId: authToken.tokenId,
      principal: { kind: 'admin-token', token: authToken },
      lease,
      confirmDispatch: async admittedEvent => {
        const dispatchCheck = await plainRpc(
          ledger.confirmDispatch({ ...confirmInput, admittedEvent })
        );
        return dispatchCheck.status === 'ok'
          ? {
              status: 'ok' as const,
              ...(dispatchCheck.admittedRecorded === true
                ? { admittedRecorded: true as const }
                : {}),
            }
          : { status: 'revoked' as const };
      },
      reconfirmDispatch: async () => {
        const dispatchCheck = await plainRpc(ledger.confirmDispatch(confirmInput));
        return dispatchCheck.status === 'ok'
          ? { status: 'ok' as const }
          : { status: 'revoked' as const };
      },
      recordAudit: async event => {
        disposeRpcResult(await auditDo.record(shard, event));
      },
      releaseLease: async () => {
        await ledger.releaseConcurrencyLease({
          subject: authToken.subject,
          leaseId: lease.leaseId,
        });
      },
    });
  }

  return invalidRequest('not found', 404);
}

const SWEEP_BATCH_SIZE = 8;

export async function sweepActiveTokensAgainstUtsFeed(
  env: Env,
  deps: HandlerDeps = {},
  waitUntil: (promise: Promise<unknown>) => void = () => undefined
): Promise<{ checked: number; revoked: number }> {
  const config = readConfig(env);
  const authDeps = deps.authDeps ? deps.authDeps(env, config) : defaultAuthDeps(env, config);
  if (!authDeps) return { checked: 0, revoked: 0 };
  const nowMs = deps.nowMs?.();

  let checked = 0;
  let revoked = 0;
  // Sweep every known service, enabled or not, so disabling a service never strands live tokens.
  for (const service of INTERNAL_READ_PROXY_KNOWN_SERVICES) {
    // One failing ledger must not stop the sweep of every other service's tokens.
    try {
      const ledger = tokenLedgerStub(env, config, service);
      const active = await ledger.listActiveTokensForRevocationSweep(
        nowMs === undefined ? {} : { nowMs }
      );
      try {
        // Check tokens in bounded parallel batches so overlapping `feed: 'refresh'` calls
        // coalesce onto one in-flight feed refresh; each token keeps its own error isolation.
        for (let start = 0; start < active.length; start += SWEEP_BATCH_SIZE) {
          const batch = active.slice(start, start + SWEEP_BATCH_SIZE);
          await Promise.all(
            batch.map(async token => {
              try {
                const feed = await authDeps.verifier.checkBrowserSession(
                  {
                    sub: token.subject,
                    sid: token.tokenId,
                    issuedAt: Math.floor(token.createdAt / 1000),
                  },
                  { waitUntil, feed: 'refresh' }
                );
                checked += 1;
                if (feed.ok) {
                  const coverage = await plainRpc(
                    ledger.recordTokenFeedCheck({
                      tokenId: token.tokenId,
                      service,
                      ...(feed.feedHeadAt === undefined
                        ? {}
                        : { verifiedAtMs: feed.feedHeadAt }),
                      ...(nowMs === undefined ? {} : { nowMs }),
                    })
                  );
                  if (coverage.status === 'revoked_coverage_gap') revoked += 1;
                } else if (feed.reason === 'revoked_session') {
                  const res = await plainRpc(
                    ledger.revokeTokenFromFeed({
                      tokenId: token.tokenId,
                      service,
                      reason: 'revoked_session',
                      ...(nowMs === undefined ? {} : { nowMs }),
                    })
                  );
                  if (res.revoked) revoked += 1;
                }
                // On 503 `revocation_unavailable` or `account_blocked`, intentionally neither advance
                // `feed_verified` nor permanently revoke: a brief outage retries on the next 5m tick,
                // a >60m blindness window fails closed on the next check, and stale pre-unblock
                // `account_blocked` snapshots cannot destroy freshly minted post-unblock tokens.
              } catch (tokenError) {
                console.warn(
                  JSON.stringify({
                    event: 'internal_read_proxy.revocation_sweep_token_failed',
                    service,
                    error: tokenError instanceof Error ? tokenError.name : 'Error',
                  })
                );
              }
            })
          );
        }
      } finally {
        disposeRpcResult(active);
      }
    } catch (error) {
      console.warn(
        JSON.stringify({
          event: 'internal_read_proxy.revocation_sweep_failed',
          service,
          error: error instanceof Error ? error.name : 'Error',
        })
      );
    }
  }
  return { checked, revoked };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return await handleRequest(request, env, ctx);
  },
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    ctx.waitUntil(
      sweepActiveTokensAgainstUtsFeed(env, {}, promise => {
        ctx.waitUntil(promise);
      })
    );
  },
};
