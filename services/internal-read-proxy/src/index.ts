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
  UTS_STAFF_AUTHORIZATION_HEADER,
  isInternalReadProxyServiceEnabled,
  type InternalReadProxyKnownService,
  type InternalReadProxyManageResult,
  type InternalReadProxyTokenSummary,
} from '@kilocode/sts-contracts';
import { disposeRpcResult, plainRpcResult } from '@kilocode/uts-contracts';
import {
  createProxyVerifier,
  extractBearer,
  fetchWebEligibility,
  verifyManageRequest,
  verifyQueryAuthority,
  verifyStsWorkload,
  type AuthDeps,
  type QueryAuthorityResult,
} from './auth';
import { AuditDO } from './audit-do';
import { auditShardStub, readConfig, tokenLedgerStub, type Env, type ProxyConfig } from './env';
import {
  encodeRouteOutput,
  findRoute,
  type AuthenticatedToken,
  type RouteConnectionRefusal,
  type RouteDeps,
  type RouteExecutor,
} from './routes';
import {
  buildQueryAuditEvent,
  jsonResponse,
  queryAuditShard,
  runAdmittedQuery,
  serviceResponse,
  type ConfirmDispatchResult,
  type PreAdmittedDispatch,
} from './query-execution';
import {
  TokenLedgerDO,
  sha256Hex,
  type AdmitExecutionOutcome,
  type AdmitWorkloadExecutionOutcome,
  type AuthenticateAdmitOutcome,
  type AuthenticateTokenOutcome,
  type FeedSweepCheckItem,
} from './token-ledger';
import { readBoundedBody } from './upstream';

export { AuditDO, TokenLedgerDO };

export type HandlerDeps = RouteDeps & {
  authDeps?: (env: Env, config: ProxyConfig) => AuthDeps | null;
  nowMs?: () => number;
};

const REQUEST_BODY_READ_TIMEOUT_MS = 10_000;
const DECODER = new TextDecoder();
const REQUEST_BODY_READ_FAILURES = {
  too_large: { status: 413, message: 'request body too large' },
  timeout: { status: 408, message: 'request body read timed out' },
  failed: { status: 400, message: 'failed to read request body' },
} as const;
const LEDGER_UNAVAILABLE: InternalReadProxyManageResult = {
  status: 'unavailable',
  retryAfterSeconds: 10,
};

// Bounded isolate cache of strictly immutable token metadata (tokenId, subject, service,
// permissionGeneration, createdAt, allowedBuckets). NEVER caches authorization, liveness,
// revocation, or eligibility: every request still verifies live UTS feed, live Web eligibility,
// and live TokenLedgerDO state atomically before dispatch. Used solely to collapse Hop 1 + Hop 2
// into a single `authenticateAdmitAndConfirm` DO RPC on warm isolates.
const MAX_TOKEN_META_CACHE = 512;
type CachedTokenMeta = {
  token: AuthenticatedToken;
  rateLimitedUntilMs?: number;
};
const tokenMetaCache = new Map<string, CachedTokenMeta>();

function rememberTokenMeta(tokenHash: string, token: AuthenticatedToken): void {
  const existing = tokenMetaCache.get(tokenHash);
  if (existing === undefined && tokenMetaCache.size >= MAX_TOKEN_META_CACHE) {
    const oldestKey = tokenMetaCache.keys().next().value;
    if (oldestKey !== undefined) tokenMetaCache.delete(oldestKey);
  }
  tokenMetaCache.set(tokenHash, {
    token,
    ...(existing?.rateLimitedUntilMs === undefined
      ? {}
      : { rateLimitedUntilMs: existing.rateLimitedUntilMs }),
  });
}

function evictSubjectTokens(subject: string): void {
  for (const [key, entry] of tokenMetaCache) {
    if (entry.token.subject === subject) tokenMetaCache.delete(key);
  }
}

function evictTokenId(tokenId: string): void {
  for (const [key, entry] of tokenMetaCache) {
    if (entry.token.tokenId === tokenId) tokenMetaCache.delete(key);
  }
}

/** Recognizes workerd's rolling-deploy missing-RPC-method rejection for `method` specifically. */
function isMissingRpcMethod(error: unknown, method: string): boolean {
  return (
    error instanceof Error &&
    ((error.message.includes('does not implement the method') && error.message.includes(method)) ||
      (error instanceof TypeError &&
        error.message.includes('is not a function') &&
        error.message.includes(method)))
  );
}

/** The retryable 503 every ledger-admission failure answers; admission is never retried here. */
function unavailable503(): Response {
  return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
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
  const text = DECODER.decode(read.bytes).trim();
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
    authDeps.verifier.warm({ waitUntil });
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
          const denied = await plainRpcResult(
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
        const res = await plainRpcResult(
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
          await plainRpcResult(tokenLedgerStub(env, config, service).list({ subject, service }))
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
              return await plainRpcResult(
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
        if (res.status !== 'not_found') {
          if (res.status === 'revoked') evictTokenId(parsed.data.tokenId);
          return manageResponse(res);
        }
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
    evictSubjectTokens(parsed.data.subject);
    const results = await fanOutLedgers(
      INTERNAL_READ_PROXY_KNOWN_SERVICES,
      async (service): Promise<InternalReadProxyManageResult> =>
        await plainRpcResult(
          tokenLedgerStub(env, config, service).revokeSubject(service, parsed.data)
        )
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
      authDeps.verifier.warm({ waitUntil });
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
      const workloadShard = queryAuditShard(workloadTokenId);
      const workloadAuditDo = auditShardStub(env, config, workloadShard);
      const workloadPrincipal = { kind: 'workload' as const, workload: workloadAuth.workload };
      const workloadActor = { kind: 'workload' as const, id: workloadAuth.workload };

      // Prepare cached secret connect and local audit metadata before admission so `admittedEvent`
      // commits atomically inside `admitWorkloadExecution` (skipping a cold AuditDO hop).
      let workloadExecutor: RouteExecutor | RouteConnectionRefusal;
      let workloadRequestAttributes: Record<string, unknown>;
      try {
        [workloadExecutor, workloadRequestAttributes] = await Promise.all([
          workloadRouteRequest.connect(env, deps, waitUntil, workloadPrincipal),
          workloadRouteRequest.buildAuditMetadata(),
        ]);
      } catch {
        return serviceResponse(encodeRouteOutput({ status: 'unavailable', retryAfterSeconds: 30 }));
      }
      const workloadAdmittedEvent =
        typeof workloadExecutor === 'function'
          ? buildQueryAuditEvent(
              config,
              'ai.kilo.internal_read_proxy.query.admitted',
              'success',
              workloadActor,
              {
                service,
                tokenId: workloadTokenId,
                operation,
                ...workloadRequestAttributes,
              }
            )
          : undefined;

      let workloadAdmission: AdmitWorkloadExecutionOutcome;
      try {
        workloadAdmission = await plainRpcResult(
          workloadLedger.admitWorkloadExecution({
            workload: workloadAuth.workload,
            service: 'sentry',
            notAfterMs: workloadAuth.expiresAtMs,
            ...(workloadAdmittedEvent === undefined
              ? {}
              : { admittedEvent: workloadAdmittedEvent }),
            ...(workloadNowMs === undefined ? {} : { nowMs: workloadNowMs }),
          })
        );
      } catch {
        return unavailable503();
      }
      if (workloadAdmission.status === 'expired') {
        const deniedEvent = buildQueryAuditEvent(
          config,
          'ai.kilo.internal_read_proxy.query.denied',
          'denied',
          workloadActor,
          {
            service,
            tokenId: workloadTokenId,
            operation,
            reason: 'credential_expired',
          }
        );
        await plainRpcResult(
          workloadLedger.recordQueryAudit({
            service: 'sentry',
            event: deniedEvent,
            ...(workloadNowMs === undefined ? {} : { nowMs: workloadNowMs }),
          })
        ).catch(async () => {
          await plainRpcResult(workloadAuditDo.record(workloadShard, deniedEvent)).catch(
            () => undefined
          );
        });
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      if (workloadAdmission.status === 'rate_limited') {
        return jsonResponse(workloadAdmission, 429, workloadAdmission.retryAfterSeconds);
      }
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
        actor: workloadActor,
        auditTokenId: workloadTokenId,
        principal: workloadPrincipal,
        lease: workloadAdmission,
        preAdmitted:
          typeof workloadExecutor === 'function'
            ? {
                kind: 'ready',
                executor: workloadExecutor,
                requestAttributes: workloadRequestAttributes,
                admittedRecorded: workloadAdmission.admittedRecorded === true,
              }
            : { kind: 'refused', refusal: workloadExecutor },
        confirmDispatch: confirmWorkloadDispatch,
        reconfirmDispatch: confirmWorkloadDispatch,
        recordAudit: async event => {
          disposeRpcResult(await workloadAuditDo.record(workloadShard, event));
        },
        releaseLease: async outcomeEvent =>
          await plainRpcResult(
            workloadLedger.releaseWorkloadLease({
              workload: workloadAuth.workload,
              leaseId: workloadAdmission.leaseId,
              ...(outcomeEvent === null
                ? {}
                : {
                    service: 'sentry' as const,
                    outcomeEvent,
                    ...(workloadNowMs === undefined ? {} : { nowMs: workloadNowMs }),
                  }),
            })
          ),
      });
    }
    if (
      rawToken === null ||
      !INTERNAL_READ_PROXY_TOKEN_PATTERN.test(rawToken) ||
      !rawToken.startsWith(`${INTERNAL_READ_PROXY_TOKEN_PREFIX}${service}_`)
    ) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    authDeps.verifier.warm({ waitUntil });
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
    const effectiveNowMs = nowMs ?? Date.now();

    const handleAuthorityDenied = async (
      token: AuthenticatedToken,
      authority: Extract<QueryAuthorityResult, { ok: false }>
    ): Promise<Response> => {
      if (authority.kind === 'unavailable') {
        return jsonResponse(
          { status: 'unavailable', retryAfterSeconds: authority.retryAfterSeconds ?? 10 },
          503,
          authority.retryAfterSeconds ?? 10
        );
      }
      tokenMetaCache.delete(tokenHash);
      const shard = queryAuditShard(token.tokenId);
      const auditDo = auditShardStub(env, config, shard);
      const deniedEvent = buildQueryAuditEvent(
        config,
        'ai.kilo.internal_read_proxy.query.denied',
        'denied',
        { kind: 'user', id: token.subject },
        {
          service,
          tokenId: token.tokenId,
          operation,
          reason: authority.reason ?? authority.kind,
        }
      );
      let deniedRecorded = false;
      if (authority.kind === 'forbidden' && authority.reason === 'revoked_session') {
        // Persist permanent token revocation AND query.denied atomically in TokenLedgerDO.
        // Never permanently revoke on `account_blocked` here because a stale isolate snapshot could
        // race a freshly minted post-unblock token; Web's block path owns durable generation revocation.
        const rev = await plainRpcResult(
          ledger.revokeTokenFromFeed({
            tokenId: token.tokenId,
            service,
            reason: 'revoked_session',
            deniedEvent,
            ...(nowMs === undefined ? {} : { nowMs }),
          })
        ).catch(() => undefined);
        deniedRecorded = rev?.deniedRecorded === true;
      } else {
        const rec = await plainRpcResult(
          ledger.recordQueryAudit({
            service,
            event: deniedEvent,
            ...(nowMs === undefined ? {} : { nowMs }),
          })
        ).catch(() => undefined);
        deniedRecorded = rec?.ok === true;
      }
      if (!deniedRecorded) {
        await plainRpcResult(auditDo.record(shard, deniedEvent)).catch(() => undefined);
      }
      const body =
        authority.kind === 'forbidden'
          ? { status: 'forbidden', reason: authority.reason ?? 'forbidden' }
          : { status: 'unauthorized' };
      return jsonResponse(body, authority.kind === 'forbidden' ? 403 : 401);
    };

    let activeLedger = ledger;
    const runAdminQuery = async (
      authToken: AuthenticatedToken,
      lease: { leaseId: string; expiresAtMs: number; admittedRecorded?: true },
      preAdmitted: PreAdmittedDispatch
    ): Promise<Response> => {
      const shard = queryAuditShard(authToken.tokenId);
      const auditDo = auditShardStub(env, config, shard);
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
        preAdmitted,
        confirmDispatch: async admittedEvent => {
          const dispatchCheck = await plainRpcResult(
            activeLedger.confirmDispatch({ ...confirmInput, admittedEvent })
          );
          if (dispatchCheck.status !== 'ok') tokenMetaCache.delete(tokenHash);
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
          const dispatchCheck = await plainRpcResult(activeLedger.confirmDispatch(confirmInput));
          if (dispatchCheck.status !== 'ok') tokenMetaCache.delete(tokenHash);
          return dispatchCheck.status === 'ok'
            ? { status: 'ok' as const }
            : { status: 'revoked' as const };
        },
        recordAudit: async event => {
          disposeRpcResult(await auditDo.record(shard, event));
        },
        releaseLease: async outcomeEvent =>
          await plainRpcResult(
            activeLedger.releaseConcurrencyLease({
              subject: authToken.subject,
              leaseId: lease.leaseId,
              ...(outcomeEvent === null
                ? {}
                : {
                    service,
                    outcomeEvent,
                    ...(nowMs === undefined ? {} : { nowMs }),
                  }),
            })
          ),
      });
    };

    // Warm fast-path: immutable token metadata hit (strictly unexpired) lets us start live
    // authority verification and local audit metadata immediately, then commit auth + rate +
    // watermark + lease + admittedEvent in ONE atomic `authenticateAdmitAndConfirm` DO RPC.
    const cachedMeta = tokenMetaCache.get(tokenHash);
    if (
      cachedMeta !== undefined &&
      cachedMeta.token.expiresAt !== undefined &&
      effectiveNowMs >= cachedMeta.token.expiresAt
    ) {
      tokenMetaCache.delete(tokenHash);
    }
    const liveCachedMeta = tokenMetaCache.get(tokenHash);
    if (
      liveCachedMeta !== undefined &&
      liveCachedMeta.token.service === service &&
      (liveCachedMeta.rateLimitedUntilMs === undefined ||
        effectiveNowMs >= liveCachedMeta.rateLimitedUntilMs)
    ) {
      const hint = liveCachedMeta.token;
      const [authority, connectOutcome, metadataOutcome] = await Promise.all([
        verifyQueryAuthority(
          {
            subject: hint.subject,
            tokenId: hint.tokenId,
            permissionGeneration: hint.permissionGeneration,
            createdAtMs: hint.createdAt,
          },
          authDeps,
          waitUntil
        ),
        routeRequest
          .connect(env, deps, waitUntil, { kind: 'admin-token', token: hint })
          .catch((): RouteConnectionRefusal => ({ status: 'unavailable', retryAfterSeconds: 30 })),
        routeRequest.buildAuditMetadata().catch(() => null),
      ]);
      if (!authority.ok) {
        // Confirm the token is still live and consume its rate window in the ledger on every
        // unsuccessful authority outcome (including 503 unavailable) so warm-path rate accounting
        // and 401-on-revoked behavior match the cold path identically.
        let liveCheck: AuthenticateTokenOutcome;
        try {
          liveCheck = await plainRpcResult(
            activeLedger.authenticateAndConsumeRate({
              tokenHash,
              service,
              ...(nowMs === undefined ? {} : { nowMs }),
            })
          );
        } catch {
          return unavailable503();
        }
        if (liveCheck.status === 'unauthorized') {
          tokenMetaCache.delete(tokenHash);
          return jsonResponse({ status: 'unauthorized' }, 401);
        }
        if (liveCheck.status === 'rate_limited') {
          liveCachedMeta.rateLimitedUntilMs = effectiveNowMs + liveCheck.retryAfterSeconds * 1000;
          return jsonResponse(liveCheck, 429, liveCheck.retryAfterSeconds);
        }
        return await handleAuthorityDenied(liveCheck, authority);
      }

      if (typeof connectOutcome === 'function' && metadataOutcome !== null) {
        const admittedEvent = buildQueryAuditEvent(
          config,
          'ai.kilo.internal_read_proxy.query.admitted',
          'success',
          { kind: 'user', id: hint.subject },
          { service, tokenId: hint.tokenId, operation, ...metadataOutcome }
        );
        let combined: AuthenticateAdmitOutcome | 'missing_rpc';
        try {
          combined = await plainRpcResult(
            activeLedger.authenticateAdmitAndConfirm({
              tokenHash,
              service,
              expectedTokenId: hint.tokenId,
              expectedSubject: hint.subject,
              expectedPermissionGeneration: hint.permissionGeneration,
              verifiedPermissionGeneration: authority.permissionGeneration,
              admittedEvent,
              ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
              ...(nowMs === undefined ? {} : { nowMs }),
            })
          );
        } catch (err) {
          // Mixed-version rolling deploy guard: match ONLY the named missing-method error and
          // recreate the DO stub before calling older methods (Cloudflare DurableObjectStub rule).
          if (isMissingRpcMethod(err, 'authenticateAdmitAndConfirm')) {
            activeLedger = tokenLedgerStub(env, config, service);
            combined = 'missing_rpc';
          } else {
            return unavailable503();
          }
        }
        if (combined !== 'missing_rpc') {
          if (combined.status === 'rate_limited') {
            liveCachedMeta.rateLimitedUntilMs = effectiveNowMs + combined.retryAfterSeconds * 1000;
            return jsonResponse(combined, 429, combined.retryAfterSeconds);
          }
          if (combined.status !== 'acquired') {
            tokenMetaCache.delete(tokenHash);
            return jsonResponse({ status: 'unauthorized' }, 401);
          }
          return await runAdminQuery(combined.token, combined, {
            kind: 'ready',
            executor: connectOutcome,
            requestAttributes: metadataOutcome,
            admittedRecorded: combined.admittedRecorded === true,
          });
        }
      }

      // Connect refusal or old-DO fallback: authenticate once and reuse the already-computed
      // authority + connectOutcome without duplicating verifyQueryAuthority or routeRequest.connect.
      let fallbackAuth: AuthenticateTokenOutcome;
      try {
        fallbackAuth = await plainRpcResult(
          activeLedger.authenticateAndConsumeRate({
            tokenHash,
            service,
            ...(nowMs === undefined ? {} : { nowMs }),
          })
        );
      } catch {
        return unavailable503();
      }
      if (fallbackAuth.status === 'unauthorized') {
        tokenMetaCache.delete(tokenHash);
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      if (fallbackAuth.status === 'rate_limited') {
        liveCachedMeta.rateLimitedUntilMs = effectiveNowMs + fallbackAuth.retryAfterSeconds * 1000;
        return jsonResponse(fallbackAuth, 429, fallbackAuth.retryAfterSeconds);
      }
      const fallbackReady =
        typeof connectOutcome === 'function' && metadataOutcome !== null
          ? { executor: connectOutcome, requestAttributes: metadataOutcome }
          : undefined;
      const fallbackAdmittedEvent =
        fallbackReady === undefined
          ? undefined
          : buildQueryAuditEvent(
              config,
              'ai.kilo.internal_read_proxy.query.admitted',
              'success',
              { kind: 'user', id: fallbackAuth.subject },
              {
                service,
                tokenId: fallbackAuth.tokenId,
                operation,
                ...fallbackReady.requestAttributes,
              }
            );
      let fallbackAdmission: AdmitExecutionOutcome;
      try {
        fallbackAdmission = await plainRpcResult(
          activeLedger.admitExecution({
            tokenId: fallbackAuth.tokenId,
            subject: fallbackAuth.subject,
            service,
            verifiedPermissionGeneration: authority.permissionGeneration,
            ...(fallbackAdmittedEvent === undefined
              ? {}
              : { admittedEvent: fallbackAdmittedEvent }),
            ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
            ...(nowMs === undefined ? {} : { nowMs }),
          })
        );
      } catch {
        return unavailable503();
      }
      if (fallbackAdmission.status === 'rate_limited') {
        liveCachedMeta.rateLimitedUntilMs =
          effectiveNowMs + fallbackAdmission.retryAfterSeconds * 1000;
        return jsonResponse(fallbackAdmission, 429, fallbackAdmission.retryAfterSeconds);
      }
      if (fallbackAdmission.status !== 'acquired') {
        tokenMetaCache.delete(tokenHash);
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      const fallbackPreAdmitted: PreAdmittedDispatch =
        fallbackReady !== undefined
          ? {
              kind: 'ready',
              executor: fallbackReady.executor,
              requestAttributes: fallbackReady.requestAttributes,
              admittedRecorded: fallbackAdmission.admittedRecorded === true,
            }
          : {
              kind: 'refused',
              refusal:
                typeof connectOutcome === 'function'
                  ? { status: 'unavailable', retryAfterSeconds: 30 }
                  : connectOutcome,
            };
      return await runAdminQuery(fallbackAuth, fallbackAdmission, fallbackPreAdmitted);
    }

    // Cold path (unknown token, cold isolate, or rate-limited token): authenticate in the ledger
    // first so forged/revoked/rate-limited callers never touch UTS_FEED or Web eligibility.
    let authToken: AuthenticateTokenOutcome;
    try {
      authToken = await plainRpcResult(
        activeLedger.authenticateAndConsumeRate({
          tokenHash,
          service,
          ...(nowMs === undefined ? {} : { nowMs }),
        })
      );
    } catch {
      return unavailable503();
    }
    if (authToken.status === 'unauthorized') {
      tokenMetaCache.delete(tokenHash);
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    if (authToken.status === 'rate_limited') {
      if (liveCachedMeta !== undefined) {
        liveCachedMeta.rateLimitedUntilMs = effectiveNowMs + authToken.retryAfterSeconds * 1000;
      }
      return jsonResponse(authToken, 429, authToken.retryAfterSeconds);
    }
    rememberTokenMeta(tokenHash, authToken);

    // Overlap local audit metadata and cached secret connect with live authority verification so
    // `admittedEvent` commits atomically inside `admitExecution` (eliminating `confirmDispatch`).
    const [authority, connectOutcome, metadataOutcome] = await Promise.all([
      verifyQueryAuthority(
        {
          subject: authToken.subject,
          tokenId: authToken.tokenId,
          permissionGeneration: authToken.permissionGeneration,
          createdAtMs: authToken.createdAt,
        },
        authDeps,
        waitUntil
      ),
      routeRequest
        .connect(env, deps, waitUntil, { kind: 'admin-token', token: authToken })
        .catch((): RouteConnectionRefusal => ({ status: 'unavailable', retryAfterSeconds: 30 })),
      routeRequest.buildAuditMetadata().catch(() => null),
    ]);
    if (!authority.ok) {
      return await handleAuthorityDenied(authToken, authority);
    }
    const prepared =
      typeof connectOutcome === 'function' && metadataOutcome !== null
        ? { executor: connectOutcome, requestAttributes: metadataOutcome }
        : undefined;
    const admittedEvent =
      prepared === undefined
        ? undefined
        : buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.admitted',
            'success',
            { kind: 'user', id: authToken.subject },
            { service, tokenId: authToken.tokenId, operation, ...prepared.requestAttributes }
          );
    let admission: AdmitExecutionOutcome;
    try {
      admission = await plainRpcResult(
        activeLedger.admitExecution({
          tokenId: authToken.tokenId,
          subject: authToken.subject,
          service,
          verifiedPermissionGeneration: authority.permissionGeneration,
          ...(admittedEvent === undefined ? {} : { admittedEvent }),
          ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
          ...(nowMs === undefined ? {} : { nowMs }),
        })
      );
    } catch {
      return unavailable503();
    }
    if (admission.status === 'rate_limited') {
      const entry = tokenMetaCache.get(tokenHash);
      if (entry !== undefined) {
        entry.rateLimitedUntilMs = effectiveNowMs + admission.retryAfterSeconds * 1000;
      }
      return jsonResponse(admission, 429, admission.retryAfterSeconds);
    }
    if (admission.status !== 'acquired') {
      tokenMetaCache.delete(tokenHash);
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    const preAdmitted: PreAdmittedDispatch =
      prepared !== undefined
        ? {
            kind: 'ready',
            executor: prepared.executor,
            requestAttributes: prepared.requestAttributes,
            admittedRecorded: admission.admittedRecorded === true,
          }
        : {
            kind: 'refused',
            refusal:
              typeof connectOutcome === 'function'
                ? { status: 'unavailable', retryAfterSeconds: 30 }
                : connectOutcome,
          };
    return await runAdminQuery(authToken, admission, preAdmitted);
  }

  return invalidRequest('not found', 404);
}

const SWEEP_CHECK_CONCURRENCY = 32;
const SWEEP_BATCH_WRITE_SIZE = 64;
const SWEEP_FALLBACK_CONCURRENCY = 8;

type SweptToken = {
  tokenId: string;
  subject: string;
  service: InternalReadProxyKnownService;
  createdAt: number;
};

export async function sweepActiveTokensAgainstUtsFeed(
  env: Env,
  deps: HandlerDeps = {},
  waitUntil: (promise: Promise<unknown>) => void = () => undefined
): Promise<{ checked: number; revoked: number }> {
  const config = readConfig(env);
  const authDeps = deps.authDeps ? deps.authDeps(env, config) : defaultAuthDeps(env, config);
  if (!authDeps) return { checked: 0, revoked: 0 };
  const nowMs = deps.nowMs?.();

  // 1. Fan out active-token listing across all 5 service ledgers in parallel (preserving per-service
  // error isolation so one failing ledger never blocks the other services).
  const listed = await Promise.all(
    INTERNAL_READ_PROXY_KNOWN_SERVICES.map(async service => {
      try {
        const ledger = tokenLedgerStub(env, config, service);
        const active = await ledger.listActiveTokensForRevocationSweep(
          nowMs === undefined ? {} : { nowMs }
        );
        try {
          const copy: SweptToken[] = active.map(t => ({
            tokenId: t.tokenId,
            subject: t.subject,
            service,
            createdAt: t.createdAt,
          }));
          return { service, ledger, tokens: copy };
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
        return null;
      }
    })
  );

  const ledgerByService = new Map<
    InternalReadProxyKnownService,
    DurableObjectStub<TokenLedgerDO>
  >();
  const allTokens: SweptToken[] = [];
  for (const item of listed) {
    if (item === null) continue;
    ledgerByService.set(item.service, item.ledger);
    for (const token of item.tokens) {
      allTokens.push(token);
    }
  }
  if (allTokens.length === 0) return { checked: 0, revoked: 0 };

  // 2. Check every active token individually in bounded parallel waves so all concurrent
  // `feed: 'refresh'` calls coalesce onto ONE UTS_FEED refresh while preserving exact per-token
  // `revokedSids`, `revokedBefore`, and `blockedAccounts` checks.
  let checked = 0;
  const checksByService = new Map<InternalReadProxyKnownService, FeedSweepCheckItem[]>();
  const pushCheck = (service: InternalReadProxyKnownService, check: FeedSweepCheckItem) => {
    const arr = checksByService.get(service);
    if (arr === undefined) {
      checksByService.set(service, [check]);
    } else {
      arr.push(check);
    }
  };

  for (let start = 0; start < allTokens.length; start += SWEEP_CHECK_CONCURRENCY) {
    const wave = allTokens.slice(start, start + SWEEP_CHECK_CONCURRENCY);
    await Promise.all(
      wave.map(async token => {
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
            pushCheck(token.service, {
              tokenId: token.tokenId,
              kind: 'ok',
              ...(feed.feedHeadAt === undefined ? {} : { verifiedAtMs: feed.feedHeadAt }),
            });
          } else if (feed.reason === 'revoked_session') {
            pushCheck(token.service, { tokenId: token.tokenId, kind: 'revoked_session' });
          }
          // On 503 `revocation_unavailable` or `account_blocked`, intentionally neither advance
          // `feed_verified` nor permanently revoke.
        } catch (tokenError) {
          console.warn(
            JSON.stringify({
              event: 'internal_read_proxy.revocation_sweep_token_failed',
              service: token.service,
              error: tokenError instanceof Error ? tokenError.name : 'Error',
            })
          );
        }
      })
    );
  }

  // 3. Apply feed-sweep outcomes in parallel via bounded batches (recreating the DO stub before
  // per-token fallback if rolling over an older DO without `applyFeedSweepBatch`).
  let revoked = 0;
  await Promise.all(
    [...checksByService.entries()].map(async ([service, checks]) => {
      let ledger = ledgerByService.get(service);
      if (ledger === undefined || checks.length === 0) return;
      let useFallback = false;
      for (let start = 0; start < checks.length; start += SWEEP_BATCH_WRITE_SIZE) {
        const chunk = checks.slice(start, start + SWEEP_BATCH_WRITE_SIZE);
        if (!useFallback) {
          try {
            const res = await plainRpcResult(
              ledger.applyFeedSweepBatch({
                service,
                checks: chunk,
                ...(nowMs === undefined ? {} : { nowMs }),
              })
            );
            revoked += res.revoked;
            continue;
          } catch (batchErr) {
            // Always obtain a fresh DO stub after any RPC exception before calling later chunks
            // or fallback methods (Cloudflare DurableObjectStub exception contract).
            ledger = tokenLedgerStub(env, config, service);
            if (isMissingRpcMethod(batchErr, 'applyFeedSweepBatch')) {
              useFallback = true;
            } else {
              console.warn(
                JSON.stringify({
                  event: 'internal_read_proxy.revocation_sweep_failed',
                  service,
                  error: batchErr instanceof Error ? batchErr.name : 'Error',
                })
              );
              continue;
            }
          }
        }
        for (let fb = 0; fb < chunk.length; fb += SWEEP_FALLBACK_CONCURRENCY) {
          const fbSlice = chunk.slice(fb, fb + SWEEP_FALLBACK_CONCURRENCY);
          await Promise.all(
            fbSlice.map(async item => {
              const itemLedger = tokenLedgerStub(env, config, service);
              try {
                if (item.kind === 'ok') {
                  const coverage = await plainRpcResult(
                    itemLedger.recordTokenFeedCheck({
                      tokenId: item.tokenId,
                      service,
                      ...(item.verifiedAtMs === undefined
                        ? {}
                        : { verifiedAtMs: item.verifiedAtMs }),
                      ...(nowMs === undefined ? {} : { nowMs }),
                    })
                  );
                  if (coverage.status === 'revoked_coverage_gap') revoked += 1;
                } else {
                  const res = await plainRpcResult(
                    itemLedger.revokeTokenFromFeed({
                      tokenId: item.tokenId,
                      service,
                      reason: 'revoked_session',
                      ...(nowMs === undefined ? {} : { nowMs }),
                    })
                  );
                  if (res.revoked) revoked += 1;
                }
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
      }
    })
  );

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
