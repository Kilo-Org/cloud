import {
  INTERNAL_READ_PROXY_KNOWN_SERVICES,
  INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
  INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY,
  INTERNAL_READ_PROXY_MINT_ACTION,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  INTERNAL_READ_PROXY_TOKEN_PREFIX,
  InternalReadProxyListRequestSchema,
  InternalReadProxyMintRequestSchema,
  InternalReadProxyRevokeRequestSchema,
  InternalReadProxyRevokeSubjectRequestSchema,
  STS_INTERNAL_READ_PROXY_AXIOM_READ,
  STS_INTERNAL_READ_PROXY_BILLING_READ,
  STS_INTERNAL_READ_PROXY_DB_EXPLAIN,
  STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ,
  STS_INTERNAL_READ_PROXY_POSTHOG_READ,
  STS_INTERNAL_READ_PROXY_PYLON_READ,
  STS_INTERNAL_READ_PROXY_SENTRY_READ,
  STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE,
  STS_SCOPE_WORKLOADS,
  UTS_STAFF_AUTHORIZATION_HEADER,
  hashInternalReadProxyMintParams,
  isInternalReadProxyServiceEnabled,
  isInternalReadProxyWorkloadOnlyService,
  type AuditEvent,
  type InternalReadProxyKnownService,
  type InternalReadProxyManageResult,
  type InternalReadProxyTokenSummary,
} from '@kilocode/sts-contracts';
import { disposeRpcResult, plainRpcResult } from '@kilocode/uts-contracts';
import {
  createProxyVerifier,
  extractBearer,
  fetchWebEligibility,
  prefetchWebEligibilityToken,
  verifyManageRequest,
  verifyQueryAuthority,
  verifyQueryWorkloadToken,
  verifyStsWorkload,
  type AuthDeps,
  type QueryAuthorityResult,
} from './auth';
import { AuditDO } from './audit-do';
import { signDoRpcCall } from './do-rpc-auth';
import { auditShardStub, readConfig, tokenLedgerStub, type Env, type ProxyConfig } from './env';
import { findRoute, type AuthenticatedToken, type RouteDeps } from './routes';
import {
  buildQueryAuditEvent,
  jsonResponse,
  queryAuditShard,
  runAdmittedQuery,
  type PreparedDispatch,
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
import { parseTraceContext, runWithTraceContext } from './trace';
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

type WorkloadDataRoute = Readonly<{
  service: 'axiom' | 'billing' | 'db' | 'perf-profile' | 'posthog' | 'pylon' | 'sentry';
  scope: string;
  workloads: readonly string[];
}>;

const WORKLOAD_DATA_ROUTES: ReadonlyMap<string, WorkloadDataRoute> = new Map<
  string,
  WorkloadDataRoute
>([
  [
    INTERNAL_READ_PROXY_PATHS.axiomApl,
    {
      service: 'axiom',
      scope: STS_INTERNAL_READ_PROXY_AXIOM_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_AXIOM_READ.scope],
    },
  ],
  [
    INTERNAL_READ_PROXY_PATHS.dbExplain,
    {
      service: 'db',
      scope: STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_DB_EXPLAIN.scope],
    },
  ],
  ...(
    [
      INTERNAL_READ_PROXY_PATHS.sentryProjectsList,
      INTERNAL_READ_PROXY_PATHS.sentryIssuesList,
      INTERNAL_READ_PROXY_PATHS.sentryIssuesGet,
      INTERNAL_READ_PROXY_PATHS.sentryIssuesEvents,
      INTERNAL_READ_PROXY_PATHS.sentryEventsGet,
      INTERNAL_READ_PROXY_PATHS.sentryReleasesGet,
      INTERNAL_READ_PROXY_PATHS.sentryStatsGet,
    ] as const
  ).map((path): readonly [string, WorkloadDataRoute] => [
    path,
    {
      service: 'sentry',
      scope: STS_INTERNAL_READ_PROXY_SENTRY_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_SENTRY_READ.scope],
    },
  ]),
  ...(
    [
      INTERNAL_READ_PROXY_PATHS.posthogFlagsList,
      INTERNAL_READ_PROXY_PATHS.posthogFlagsGet,
      INTERNAL_READ_PROXY_PATHS.posthogFlagsStatus,
      INTERNAL_READ_PROXY_PATHS.posthogFlagsDependents,
      INTERNAL_READ_PROXY_PATHS.posthogFlagsScheduledChanges,
    ] as const
  ).map((path): readonly [string, WorkloadDataRoute] => [
    path,
    {
      service: 'posthog',
      scope: STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_POSTHOG_READ.scope],
    },
  ]),
  ...(
    [
      INTERNAL_READ_PROXY_PATHS.billingCloudflareUsage,
      INTERNAL_READ_PROXY_PATHS.billingVercelCharges,
      INTERNAL_READ_PROXY_PATHS.billingAwsCost,
      INTERNAL_READ_PROXY_PATHS.billingAxiomIngest,
    ] as const
  ).map((path): readonly [string, WorkloadDataRoute] => [
    path,
    {
      service: 'billing',
      scope: STS_INTERNAL_READ_PROXY_BILLING_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_BILLING_READ.scope],
    },
  ]),
  ...(
    [
      INTERNAL_READ_PROXY_PATHS.pylonIssuesSearch,
      INTERNAL_READ_PROXY_PATHS.pylonIssuesGet,
      INTERNAL_READ_PROXY_PATHS.pylonIssuesMessages,
    ] as const
  ).map((path): readonly [string, WorkloadDataRoute] => [
    path,
    {
      service: 'pylon',
      scope: STS_INTERNAL_READ_PROXY_PYLON_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_PYLON_READ.scope],
    },
  ]),
  ...(
    [INTERNAL_READ_PROXY_PATHS.cloudflarePprof, INTERNAL_READ_PROXY_PATHS.tracesWaterfall] as const
  ).map((path): readonly [string, WorkloadDataRoute] => [
    path,
    {
      service: 'perf-profile',
      scope: STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope,
      workloads: STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_PERF_PROFILE_READ.scope],
    },
  ]),
]);

function ledgerAuth(
  env: Env,
  stub: DurableObjectStub<TokenLedgerDO>,
  method: string
): Promise<string | undefined> {
  return signDoRpcCall(env, 'TokenLedgerDO', method, stub.id.toString());
}

async function recordQueryAuditShard(
  env: Env,
  config: ProxyConfig,
  tokenId: string,
  event: AuditEvent
): Promise<boolean> {
  let recorded: { ok: boolean } | undefined;
  try {
    const shard = queryAuditShard(tokenId);
    const auditStub = auditShardStub(env, config, shard);
    recorded = await auditStub.record(
      shard,
      event,
      await signDoRpcCall(env, 'AuditDO', 'record', auditStub.id.toString())
    );
    return recorded.ok === true;
  } catch {
    return false;
  } finally {
    if (recorded !== undefined) disposeRpcResult(recorded);
  }
}

// Bounded isolate cache of strictly immutable token metadata (tokenId, subject, service,
// permissionGeneration, createdAt, allowedBuckets) and per-token rate-window deadlines. NEVER
// caches authorization, liveness, revocation, or eligibility: every request still verifies live
// UTS feed, live Web eligibility, and live TokenLedgerDO state atomically before dispatch. Used to
// collapse Hop 1 + Hop 2 into a single `authenticateAdmitAndConfirm` DO RPC on warm isolates and to
// short-circuit retries while a fixed per-minute rate window is still exhausted.
const MAX_TOKEN_META_CACHE = 512;
const MAX_RATE_LIMIT_CACHE_TTL_MS = 60_000;
type CachedTokenMeta = {
  token?: AuthenticatedToken;
  service: InternalReadProxyKnownService;
  rateLimitedUntilMs?: number;
};
const tokenMetaCache = new Map<string, CachedTokenMeta>();

function setCachedTokenMeta(tokenHash: string, entry: CachedTokenMeta): void {
  // Delete first so an existing key moves to the MRU tail without consuming capacity.
  if (!tokenMetaCache.delete(tokenHash) && tokenMetaCache.size >= MAX_TOKEN_META_CACHE) {
    const oldestKey = tokenMetaCache.keys().next().value;
    if (oldestKey !== undefined) tokenMetaCache.delete(oldestKey);
  }
  tokenMetaCache.set(tokenHash, entry);
}

function getCachedTokenMeta(
  tokenHash: string,
  service: InternalReadProxyKnownService,
  nowMs: number
): CachedTokenMeta | undefined {
  const entry = tokenMetaCache.get(tokenHash);
  if (entry === undefined) return undefined;
  if (entry.token !== undefined && nowMs >= entry.token.expiresAt) {
    tokenMetaCache.delete(tokenHash);
    return undefined;
  }
  if (
    entry.token === undefined &&
    entry.rateLimitedUntilMs !== undefined &&
    nowMs >= entry.rateLimitedUntilMs
  ) {
    tokenMetaCache.delete(tokenHash);
    return undefined;
  }
  if (entry.service === service) {
    // Refresh recency on live hits so eviction protects hot tokens instead of FIFO age.
    tokenMetaCache.delete(tokenHash);
    tokenMetaCache.set(tokenHash, entry);
  }
  return entry;
}

function rememberTokenMeta(tokenHash: string, token: AuthenticatedToken): void {
  const existing = tokenMetaCache.get(tokenHash);
  setCachedTokenMeta(tokenHash, {
    token,
    service: token.service,
    ...(existing?.rateLimitedUntilMs === undefined
      ? {}
      : { rateLimitedUntilMs: existing.rateLimitedUntilMs }),
  });
}

function rememberRateLimited(
  tokenHash: string,
  service: InternalReadProxyKnownService,
  rateLimitedUntilMs: number
): void {
  const existing = tokenMetaCache.get(tokenHash);
  if (existing !== undefined) {
    existing.rateLimitedUntilMs = rateLimitedUntilMs;
    setCachedTokenMeta(tokenHash, existing);
    return;
  }
  setCachedTokenMeta(tokenHash, { service, rateLimitedUntilMs });
}

function evictColdRateLimits(): void {
  for (const [key, entry] of tokenMetaCache) {
    if (entry.token === undefined) tokenMetaCache.delete(key);
  }
}

function evictSubjectTokens(subject: string): void {
  evictColdRateLimits();
  for (const [key, entry] of tokenMetaCache) {
    if (entry.token?.subject === subject) tokenMetaCache.delete(key);
  }
}

function evictTokenIds(tokenIds: readonly string[]): void {
  evictColdRateLimits();
  if (tokenIds.length === 0) return;
  const revokedIds = new Set(tokenIds);
  for (const [key, entry] of tokenMetaCache) {
    if (entry.token !== undefined && revokedIds.has(entry.token.tokenId)) {
      tokenMetaCache.delete(key);
    }
  }
}

function evictTokenId(tokenId: string): void {
  evictTokenIds([tokenId]);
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
  return await runWithTraceContext(parseTraceContext(request.headers), () =>
    handleRequestWithTrace(request, url, env, ctx, deps)
  );
}

async function handleRequestWithTrace(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
  deps: HandlerDeps
): Promise<Response> {
  const config = readConfig(env);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const authDeps = (deps.authDeps ?? defaultAuthDeps)(env, config);
  if (authDeps === null) {
    return jsonResponse({ status: 'not_configured' }, 503, 30);
  }
  // Apply per-client rate limiting to all routes. Give `subjectsRevoke` its own bucket so query or
  // management traffic on a shared egress IP cannot starve offboarding revocations, and return
  // retryable 503 `unavailable` on management and revoke routes so callers retry safely.
  if (env.REQUEST_RATE_LIMITER !== undefined) {
    // The edge sets `cf` and overwrites `cf-connecting-ip` on internet requests. A service-binding
    // request carries no `cf` and a caller-chosen header, so those callers share one bucket.
    const client =
      request.cf === undefined
        ? 'internal'
        : request.headers.get('cf-connecting-ip')?.trim() || 'unknown';
    const isManageRoute = MANAGE_PATHS.has(url.pathname);
    const isRevokeRoute = url.pathname === INTERNAL_READ_PROXY_PATHS.subjectsRevoke;
    const limitKey = isRevokeRoute ? `irp:revoke:${client}` : `irp:${client}`;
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
    // No verifier warm / eligibility prefetch yet: STS workload authentication runs first
    // inside verifyManageRequest, and only an authorized mint may warm Web eligibility.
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
      const binding = auth.staff.decisionBinding;
      const expectedParamsHash = await hashInternalReadProxyMintParams(parsed.data);
      if (
        binding === undefined ||
        binding.action !== INTERNAL_READ_PROXY_MINT_ACTION ||
        binding.service !== parsed.data.service ||
        binding.ttl_days !== parsed.data.ttlDays ||
        binding.params_hash !== expectedParamsHash
      ) {
        console.warn(
          JSON.stringify({
            event: 'internal_read_proxy.mint.decision_binding_mismatch',
            staffSessionId: auth.staff.sid,
            requestedService: parsed.data.service,
            requestedTtlDays: parsed.data.ttlDays,
            boundService: binding?.service ?? null,
            boundTtlDays: binding?.ttl_days ?? null,
            missingBinding: binding === undefined,
          })
        );
        return manageResponse({ status: 'forbidden', reason: 'decision_binding_mismatch' });
      }
      if (!isInternalReadProxyServiceEnabled(parsed.data.service)) {
        return manageResponse({ status: 'forbidden', reason: 'service_not_enabled' });
      }
      prefetchWebEligibilityToken(env, waitUntil);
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
          const stub = tokenLedgerStub(env, config, parsed.data.service);
          const denied = await plainRpcResult(
            stub.denyMint(
              {
                subject,
                service: parsed.data.service,
                reason: denyReason,
              },
              await ledgerAuth(env, stub, 'denyMint')
            )
          );
          return manageResponse(denied);
        } catch {
          return manageResponse(LEDGER_UNAVAILABLE);
        }
      }
      try {
        const stub = tokenLedgerStub(env, config, parsed.data.service);
        const res = await plainRpcResult(
          stub.mint(
            {
              subject,

              service: parsed.data.service,
              name: parsed.data.name,
              ttlDays: parsed.data.ttlDays,
              permissionGeneration: parsed.data.permissionGeneration,
              ...(parsed.data.allowedBuckets === undefined
                ? {}
                : { allowedBuckets: parsed.data.allowedBuckets }),
              ...(parsed.data.allowedGrants === undefined
                ? {}
                : { allowedGrants: parsed.data.allowedGrants }),
            },
            await ledgerAuth(env, stub, 'mint')
          )
        );
        return manageResponse(res);
      } catch {
        return manageResponse(LEDGER_UNAVAILABLE);
      }
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensList) {
      if (auth.staff.decisionBinding !== undefined) {
        console.warn(
          JSON.stringify({
            event: 'internal_read_proxy.manage.decision_binding_mismatch',
            path: url.pathname,
            staffSessionId: auth.staff.sid,
            boundAction: auth.staff.decisionBinding.action,
          })
        );
        return manageResponse({ status: 'forbidden', reason: 'decision_binding_mismatch' });
      }
      const parsed = InternalReadProxyListRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return invalidRequest('invalid list request');
      }
      const results = await fanOutLedgers(
        targetServices(parsed.data.service),
        async (service): Promise<InternalReadProxyManageResult> => {
          const stub = tokenLedgerStub(env, config, service);
          return await plainRpcResult(
            stub.list(
              {
                subject,
                service,
                ...(parsed.data.limit === undefined ? {} : { limit: parsed.data.limit }),
              },
              await ledgerAuth(env, stub, 'list')
            )
          );
        }
      );
      if (results === null) return manageResponse(LEDGER_UNAVAILABLE);
      const tokens: InternalReadProxyTokenSummary[] = [];
      for (const result of results) {
        if (result.status !== 'listed') return manageResponse(result);
        tokens.push(...result.tokens);
      }
      // Active tokens first across ledgers too, so the merged page cap cannot hide an older
      // active token behind newer history from any service.
      const nowIso = new Date().toISOString();
      const isActive = (token: InternalReadProxyTokenSummary) =>
        token.revokedAt === null && token.expiresAt > nowIso;
      tokens.sort(
        (a, b) =>
          Number(isActive(b)) - Number(isActive(a)) || b.createdAt.localeCompare(a.createdAt)
      );
      return manageResponse({
        status: 'listed',
        tokens: tokens.slice(0, parsed.data.limit ?? INTERNAL_READ_PROXY_MAX_TOKEN_HISTORY),
      });
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensRevoke) {
      if (auth.staff.decisionBinding !== undefined) {
        console.warn(
          JSON.stringify({
            event: 'internal_read_proxy.manage.decision_binding_mismatch',
            path: url.pathname,
            staffSessionId: auth.staff.sid,
            boundAction: auth.staff.decisionBinding.action,
          })
        );
        return manageResponse({ status: 'forbidden', reason: 'decision_binding_mismatch' });
      }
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
              const stub = tokenLedgerStub(env, config, service);
              return await plainRpcResult(
                stub.revoke(
                  {
                    subject,
                    tokenId,
                    service,
                  },
                  await ledgerAuth(env, stub, 'revoke')
                )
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
      STS_SCOPE_WORKLOADS[STS_INTERNAL_READ_PROXY_SUBJECTS_REVOKE.scope],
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
    authDeps.verifier.warm({ waitUntil, issuers: 'sts' });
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
      async (service): Promise<InternalReadProxyManageResult> => {
        const stub = tokenLedgerStub(env, config, service);
        return await plainRpcResult(
          stub.revokeSubject(service, parsed.data, await ledgerAuth(env, stub, 'revokeSubject'))
        );
      }
    );
    return manageResponse(sumRevoked(results));
  }

  // --- Data-plane routes (`Bearer kilo_irp_<service>_...`, or STS workload JWT on admitted routes) ---
  const route = findRoute(url.pathname);
  if (
    route !== undefined &&
    (isInternalReadProxyServiceEnabled(route.service) ||
      isInternalReadProxyWorkloadOnlyService(route.service))
  ) {
    const { service, operation } = route;
    const rawToken = extractBearer(request, 'authorization');
    // STS workload branch: a non-`kilo_irp_` bearer reaches workload verification ONLY on routes
    // explicitly listed in `WORKLOAD_DATA_ROUTES`. Every other route refuses before reading the
    // body, calling the verifier, or touching any ledger.
    if (rawToken !== null && !rawToken.startsWith(INTERNAL_READ_PROXY_TOKEN_PREFIX)) {
      const workloadRoute = WORKLOAD_DATA_ROUTES.get(url.pathname);
      if (workloadRoute === undefined || workloadRoute.service !== service) {
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      authDeps.verifier.warm({ waitUntil, issuers: 'sts' });
      const workloadBodyRead = await readBoundedJson(request);
      if (!workloadBodyRead.ok) {
        return invalidRequest(workloadBodyRead.message, workloadBodyRead.status);
      }
      const workloadRouteParsed = route.parse(workloadBodyRead.value);
      if (!workloadRouteParsed.ok) {
        return invalidRequest(workloadRouteParsed.invalidBodyMessage);
      }
      const workloadRouteRequest = workloadRouteParsed.request;
      const workloadAuth = await verifyQueryWorkloadToken(
        request,
        { scope: workloadRoute.scope, workloads: workloadRoute.workloads },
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
      const workloadTokenId = workloadAuth.jti;
      const workloadService = workloadRoute.service;
      let workloadLedger = tokenLedgerStub(env, config, workloadService);
      const workloadNowMs = deps.nowMs?.();
      const workloadClock = workloadNowMs === undefined ? {} : { nowMs: workloadNowMs };
      const workloadPrincipal = { kind: 'workload' as const, workload: workloadAuth.workload };
      const workloadActor = { kind: 'workload' as const, id: workloadAuth.workload };

      const [connection, requestAttributes] = await Promise.all([
        workloadRouteRequest
          .connect(env, deps, waitUntil, workloadPrincipal)
          .catch(() => undefined),
        workloadRouteRequest.buildAuditMetadata().catch(() => undefined),
      ]);
      const dispatch: PreparedDispatch =
        typeof connection === 'function' && requestAttributes !== undefined
          ? { kind: 'ready', executor: connection, requestAttributes }
          : {
              kind: 'refused',
              refusal:
                connection === undefined || typeof connection === 'function'
                  ? { status: 'unavailable', retryAfterSeconds: 30 }
                  : connection,
            };
      const admittedEvent =
        dispatch.kind === 'ready'
          ? buildQueryAuditEvent(
              config,
              'ai.kilo.internal_read_proxy.query.admitted',
              'success',
              workloadActor,
              {
                service: workloadService,
                tokenId: workloadTokenId,
                operation,
                ...dispatch.requestAttributes,
              }
            )
          : undefined;
      let admission: AdmitWorkloadExecutionOutcome;
      try {
        admission = await plainRpcResult(
          workloadLedger.admitWorkloadExecution(
            {
              workload: workloadAuth.workload,
              service: workloadService,
              notAfterMs: workloadAuth.expiresAtMs,
              ...(admittedEvent === undefined ? {} : { admittedEvent }),
              ...workloadClock,
            },
            await ledgerAuth(env, workloadLedger, 'admitWorkloadExecution')
          )
        );
      } catch {
        return unavailable503();
      }
      if (admission.status === 'expired') {
        const deniedEvent = buildQueryAuditEvent(
          config,
          'ai.kilo.internal_read_proxy.query.denied',
          'denied',
          workloadActor,
          {
            service: workloadService,
            tokenId: workloadTokenId,
            operation,
            reason: 'credential_expired',
          }
        );
        let deniedRecorded = false;
        const rec = await plainRpcResult(
          workloadLedger.recordQueryAudit(
            { service: workloadService, event: deniedEvent, ...workloadClock },
            await ledgerAuth(env, workloadLedger, 'recordQueryAudit')
          )
        ).catch(() => undefined);
        deniedRecorded = rec?.ok === true;
        if (!deniedRecorded) {
          deniedRecorded = await recordQueryAuditShard(env, config, workloadTokenId, deniedEvent);
        }
        if (!deniedRecorded) {
          return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
        }
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      if (admission.status === 'rate_limited') {
        return jsonResponse(admission, 429, admission.retryAfterSeconds);
      }
      // Fence execution at the earlier of the DO concurrency lease and the STS JWT expiry so a
      // token expiring after admission cannot start or outlive its lifetime on the backend.
      const dispatchNowMs = deps.nowMs?.() ?? Date.now();
      if (dispatchNowMs >= workloadAuth.expiresAtMs) {
        const deniedEvent = buildQueryAuditEvent(
          config,
          'ai.kilo.internal_read_proxy.query.denied',
          'denied',
          workloadActor,
          {
            service: workloadService,
            tokenId: workloadTokenId,
            operation,
            reason: 'credential_expired',
          }
        );
        const released = await plainRpcResult(
          workloadLedger.releaseWorkloadLease(
            {
              workload: workloadAuth.workload,
              leaseId: admission.leaseId,
              service: workloadService,
              outcomeEvent: deniedEvent,
              ...workloadClock,
            },
            await ledgerAuth(env, workloadLedger, 'releaseWorkloadLease')
          )
        ).catch(() => undefined);
        let deniedRecorded = released?.outcomeRecorded === true;
        if (!deniedRecorded) {
          deniedRecorded = await recordQueryAuditShard(env, config, workloadTokenId, deniedEvent);
          if (deniedRecorded) {
            workloadLedger = tokenLedgerStub(env, config, workloadService);
            await plainRpcResult(
              workloadLedger.releaseWorkloadLease(
                { workload: workloadAuth.workload, leaseId: admission.leaseId },
                await ledgerAuth(env, workloadLedger, 'releaseWorkloadLease')
              )
            ).catch(() => undefined);
          }
        }
        if (!deniedRecorded) {
          return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
        }
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      const fencedLease = {
        ...admission,
        expiresAtMs: Math.min(admission.expiresAtMs, workloadAuth.expiresAtMs),
      };
      return await runAdmittedQuery({
        config,
        service: workloadService,
        operation,
        actor: workloadActor,
        auditTokenId: workloadTokenId,
        lease: fencedLease,
        dispatch,
        recordAudit: async event => {
          if (!(await recordQueryAuditShard(env, config, workloadTokenId, event))) {
            throw new Error('audit_record_refused');
          }
        },
        waitUntil,
        releaseLease: async (outcomeEvent, options) => {
          try {
            return await plainRpcResult(
              workloadLedger.releaseWorkloadLease(
                {
                  workload: workloadAuth.workload,
                  leaseId: admission.leaseId,
                  service: workloadService,
                  notAfterMs: workloadAuth.expiresAtMs,
                  ...(outcomeEvent === null ? {} : { outcomeEvent, ...workloadClock }),
                  ...(options?.retainLease === true ? { retainLease: true } : {}),
                },
                await ledgerAuth(env, workloadLedger, 'releaseWorkloadLease')
              )
            );
          } catch (error) {
            workloadLedger = tokenLedgerStub(env, config, workloadService);
            throw error;
          }
        },
      });
    }
    if (isInternalReadProxyWorkloadOnlyService(service)) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    if (
      rawToken === null ||
      !INTERNAL_READ_PROXY_TOKEN_PATTERN.test(rawToken) ||
      !rawToken.startsWith(`${INTERNAL_READ_PROXY_TOKEN_PREFIX}${service}_`)
    ) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    authDeps.verifier.warm({ waitUntil, issuers: 'uts' });
    // Read and validate the bounded request body BEFORE checking ledger/feed/eligibility so a
    // slow-dripped body cannot hold a stale authorization decision past revocation or demotion.
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return invalidRequest(bodyRead.message, bodyRead.status);
    }
    const routeParsed = route.parse(bodyRead.value);
    if (!routeParsed.ok) {
      return invalidRequest(routeParsed.invalidBodyMessage);
    }
    const routeRequest = routeParsed.request;

    const tokenHash = await sha256Hex(rawToken);
    let ledger = tokenLedgerStub(env, config, service);
    const nowMs = deps.nowMs?.();
    const effectiveNowMs = nowMs ?? Date.now();
    const clock = nowMs === undefined ? {} : { nowMs };
    const lookup = { tokenHash, service, ...clock };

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
          ledger.revokeTokenFromFeed(
            {
              tokenId: token.tokenId,
              service,
              reason: 'revoked_session',
              deniedEvent,
              ...clock,
            },
            await ledgerAuth(env, ledger, 'revokeTokenFromFeed')
          )
        ).catch(() => undefined);
        if (rev?.authFailure !== undefined) {
          console.warn(
            JSON.stringify({
              event: 'internal_read_proxy.feed_revocation_auth_failed',
              service,
              authFailure: rev.authFailure,
            })
          );
        }
        deniedRecorded = rev?.deniedRecorded === true;
      } else {
        const rec = await plainRpcResult(
          ledger.recordQueryAudit(
            {
              service,
              event: deniedEvent,
              ...clock,
            },
            await ledgerAuth(env, ledger, 'recordQueryAudit')
          )
        ).catch(() => undefined);
        deniedRecorded = rec?.ok === true;
      }
      if (!deniedRecorded) {
        deniedRecorded = await recordQueryAuditShard(env, config, token.tokenId, deniedEvent);
      }
      if (!deniedRecorded) {
        return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
      }
      const body =
        authority.kind === 'forbidden'
          ? { status: 'forbidden', reason: authority.reason ?? 'forbidden' }
          : { status: 'unauthorized' };
      return jsonResponse(body, authority.kind === 'forbidden' ? 403 : 401);
    };

    const checkAuthority = (token: AuthenticatedToken): Promise<QueryAuthorityResult> =>
      verifyQueryAuthority(
        {
          subject: token.subject,
          tokenId: token.tokenId,
          permissionGeneration: token.permissionGeneration,
          createdAtMs: token.createdAt,
        },
        authDeps,
        waitUntil
      );

    const runAdminQuery = async (
      authToken: AuthenticatedToken,
      lease: { leaseId: string; expiresAtMs: number; admittedRecorded?: true },
      dispatch: PreparedDispatch
    ): Promise<Response> =>
      await runAdmittedQuery({
        config,
        service,
        operation,
        actor: { kind: 'user', id: authToken.subject },
        auditTokenId: authToken.tokenId,
        lease,
        dispatch,
        recordAudit: async event => {
          if (!(await recordQueryAuditShard(env, config, authToken.tokenId, event))) {
            throw new Error('audit_record_refused');
          }
        },
        waitUntil,
        releaseLease: async (outcomeEvent, options) => {
          try {
            return await plainRpcResult(
              ledger.releaseConcurrencyLease(
                {
                  subject: authToken.subject,
                  leaseId: lease.leaseId,
                  service,
                  tokenId: authToken.tokenId,
                  permissionGeneration: authToken.permissionGeneration,
                  ...(outcomeEvent === null ? {} : { outcomeEvent, ...clock }),
                  ...(options?.retainLease === true ? { retainLease: true } : {}),
                },
                await ledgerAuth(env, ledger, 'releaseConcurrencyLease')
              )
            );
          } catch (error) {
            // After an RPC exception, replace the stub so any follow-up release call succeeds.
            ledger = tokenLedgerStub(env, config, service);
            throw error;
          }
        },
        reverifyAuthority: async () => {
          const authority = await checkAuthority(authToken);
          return authority.ok
            ? { ok: true }
            : { ok: false, refuse: () => handleAuthorityDenied(authToken, authority) };
        },
      });

    type QueryPreparation =
      | { kind: 'denied'; authority: Extract<QueryAuthorityResult, { ok: false }> }
      | {
          kind: 'authorized';
          authority: Extract<QueryAuthorityResult, { ok: true }>;
          dispatch: PreparedDispatch;
        };

    const prepareQuery = async (token: AuthenticatedToken): Promise<QueryPreparation> => {
      const authorityPromise = checkAuthority(token);
      const connectPromise = routeRequest
        .connect(env, deps, waitUntil, { kind: 'admin-token', token })
        .catch(() => undefined);
      const metadataPromise = routeRequest.buildAuditMetadata().catch(() => undefined);

      // Denials return immediately without waiting for unused secret preparation or metadata,
      // while extending their lifetime via `waitUntil` so a cold `secrets-client` bundle read
      // owned by this request finishes cleanly instead of stalling subsequent requests.
      const authority = await authorityPromise;
      if (!authority.ok) {
        waitUntil(Promise.all([connectPromise, metadataPromise]));
        return { kind: 'denied', authority };
      }

      const [connection, requestAttributes] = await Promise.all([connectPromise, metadataPromise]);
      const dispatch: PreparedDispatch =
        typeof connection === 'function' && requestAttributes !== undefined
          ? { kind: 'ready', executor: connection, requestAttributes }
          : {
              kind: 'refused',
              refusal:
                connection === undefined || typeof connection === 'function'
                  ? { status: 'unavailable', retryAfterSeconds: 30 }
                  : connection,
            };
      return { kind: 'authorized', authority, dispatch };
    };

    const buildAdmittedEvent = (
      token: AuthenticatedToken,
      dispatch: PreparedDispatch
    ): AuditEvent | undefined =>
      dispatch.kind === 'ready'
        ? buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.admitted',
            'success',
            { kind: 'user', id: token.subject },
            { service, tokenId: token.tokenId, operation, ...dispatch.requestAttributes }
          )
        : undefined;

    const liveCachedMeta = getCachedTokenMeta(tokenHash, service, effectiveNowMs);
    const rateLimitedResponse = (retryAfterSeconds: number) =>
      jsonResponse({ status: 'rate_limited', retryAfterSeconds }, 429, retryAfterSeconds);
    const cacheRateLimit = (retryAfterSeconds: number, untilMs?: number) => {
      const rawUntilMs = untilMs ?? effectiveNowMs + retryAfterSeconds * 1000;
      const rateLimitedUntilMs = Math.min(rawUntilMs, effectiveNowMs + MAX_RATE_LIMIT_CACHE_TTL_MS);
      if (rateLimitedUntilMs > effectiveNowMs) {
        rememberRateLimited(tokenHash, service, rateLimitedUntilMs);
      }
      return rateLimitedResponse(retryAfterSeconds);
    };
    const unauthorized = () => {
      tokenMetaCache.delete(tokenHash);
      return jsonResponse({ status: 'unauthorized' }, 401);
    };

    // A future fixed per-minute rate-window deadline answers locally without prepareQuery or
    // ledger RPCs. Concurrency-lease refusals never install a deadline.
    if (
      liveCachedMeta !== undefined &&
      liveCachedMeta.service === service &&
      liveCachedMeta.rateLimitedUntilMs !== undefined &&
      effectiveNowMs < liveCachedMeta.rateLimitedUntilMs
    ) {
      return rateLimitedResponse(
        Math.max(1, Math.ceil((liveCachedMeta.rateLimitedUntilMs - effectiveNowMs) / 1000))
      );
    }

    // Warm path: only immutable token metadata is cached. Authority and ledger admission are live.
    let preparation: QueryPreparation | undefined;
    let deniedWarmAuthority = false;
    if (liveCachedMeta?.token !== undefined && liveCachedMeta.service === service) {
      const hint = liveCachedMeta.token;
      preparation = await prepareQuery(hint);
      if (preparation.kind === 'authorized') {
        const { authority, dispatch } = preparation;
        const admittedEvent = buildAdmittedEvent(hint, dispatch);
        // Protocol floor: production ledgers have run >= efe4492645 (`authenticateAdmitAndConfirm`
        // + `admitExecution.admittedEvent`) since workflow run 48990092086, so any RPC throw here
        // fails closed with 503 rather than falling back to a legacy multi-RPC protocol.
        let combined: AuthenticateAdmitOutcome;
        try {
          combined = await plainRpcResult(
            ledger.authenticateAdmitAndConfirm(
              {
                ...lookup,
                expectedTokenId: hint.tokenId,
                expectedSubject: hint.subject,
                expectedPermissionGeneration: hint.permissionGeneration,
                verifiedPermissionGeneration: authority.permissionGeneration,
                ...(admittedEvent === undefined ? {} : { admittedEvent }),
                ...(authority.feedHeadAt === undefined
                  ? {}
                  : { verifiedAtMs: authority.feedHeadAt }),
              },
              await ledgerAuth(env, ledger, 'authenticateAdmitAndConfirm')
            )
          );
        } catch {
          return unavailable503();
        }
        if (combined.status === 'rate_limited') {
          return combined.windowResetAtMs === undefined
            ? rateLimitedResponse(combined.retryAfterSeconds)
            : cacheRateLimit(combined.retryAfterSeconds, combined.windowResetAtMs);
        }
        if (combined.status !== 'acquired') return unauthorized();
        return await runAdminQuery(combined.token, combined, dispatch);
      }
      deniedWarmAuthority = true;
    }

    // Cold token, rate-limited hint, or a refused warm preparation: validate token liveness
    // and consume a rate slot before responding (including on authority denial or outage).
    // The eligibility-token prefetch is deferred until this lookup hits, so unknown digests
    // never contend at the STS mint or the real ledger for eligibility work.
    let authToken: AuthenticateTokenOutcome;
    try {
      authToken = await plainRpcResult(
        ledger.authenticateAndConsumeRate(
          lookup,
          await ledgerAuth(env, ledger, 'authenticateAndConsumeRate')
        )
      );
    } catch {
      return unavailable503();
    }
    if (authToken.status === 'unauthorized') return unauthorized();
    if (authToken.status === 'rate_limited') return cacheRateLimit(authToken.retryAfterSeconds);

    if (!deniedWarmAuthority) prefetchWebEligibilityToken(env, waitUntil);
    if (preparation === undefined) {
      rememberTokenMeta(tokenHash, authToken);
      preparation = await prepareQuery(authToken);
    }
    if (preparation.kind === 'denied') {
      return await handleAuthorityDenied(authToken, preparation.authority);
    }
    const { authority, dispatch } = preparation;

    const admittedEvent = buildAdmittedEvent(authToken, dispatch);
    let admission: AdmitExecutionOutcome;
    try {
      admission = await plainRpcResult(
        ledger.admitExecution(
          {
            tokenId: authToken.tokenId,
            subject: authToken.subject,
            service,
            verifiedPermissionGeneration: authority.permissionGeneration,
            ...(admittedEvent === undefined ? {} : { admittedEvent }),
            ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
            ...clock,
          },
          await ledgerAuth(env, ledger, 'admitExecution')
        )
      );
    } catch {
      return unavailable503();
    }
    if (admission.status === 'rate_limited') {
      return rateLimitedResponse(admission.retryAfterSeconds);
    }
    if (admission.status !== 'acquired') return unauthorized();
    return await runAdminQuery(authToken, admission, dispatch);
  }

  return invalidRequest('not found', 404);
}

const SWEEP_BATCH_WRITE_SIZE = 64;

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
  // Bootstrap the UTS verifier lazily: only a ledger that actually holds active tokens can
  // need a feed check, so the first non-empty listing warms it (once, while the remaining
  // ledgers are still listing) and an all-empty sweep never touches UTS at all.
  let warmed = false;
  const warmOnce = (): void => {
    if (warmed) return;
    warmed = true;
    authDeps.verifier.warm({ waitUntil, issuers: 'uts' });
  };

  // 1. Fan out active-token listing across all 5 service ledgers in parallel (preserving per-service
  // error isolation so one failing ledger never blocks the other services).
  const listed = await Promise.all(
    INTERNAL_READ_PROXY_KNOWN_SERVICES.map(async service => {
      try {
        const ledger = tokenLedgerStub(env, config, service);
        const active = await ledger.listActiveTokensForRevocationSweep(
          nowMs === undefined ? {} : { nowMs },
          await ledgerAuth(env, ledger, 'listActiveTokensForRevocationSweep')
        );
        try {
          const copy: SweptToken[] = active.map(t => ({
            tokenId: t.tokenId,
            subject: t.subject,
            service,
            createdAt: t.createdAt,
          }));
          if (copy.length > 0) warmOnce();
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

  // One refresh for this sweep, then per-token checks of the held signed feed. A malformed
  // record never touches the feed; in that case, the next record owns the refresh instead.
  let checked = 0;
  let refresh: 'pending' | 'succeeded' | 'failed' = 'pending';
  const checksByService = new Map<InternalReadProxyKnownService, FeedSweepCheckItem[]>();

  for (const token of allTokens) {
    const record = {
      sub: token.subject,
      sid: token.tokenId,
      issuedAt: Math.floor(token.createdAt / 1000),
    };
    const refreshing = refresh === 'pending';
    try {
      let feed = await authDeps.verifier.checkBrowserSession(
        record,
        refreshing
          ? { waitUntil, feed: 'refresh', allowHeldDenialOnRefreshFailure: false }
          : { waitUntil, feed: 'held-only' }
      );
      checked += 1;
      if (refreshing) {
        if (!feed.ok && feed.reason === 'invalid_session_record') continue;
        refresh = !feed.ok && feed.status === 503 ? 'failed' : 'succeeded';
        if (refresh === 'failed') {
          // A cached denial remains authoritative during an outage, as on the per-query path.
          // A held success never advances coverage unless this sweep refreshed successfully.
          feed = await authDeps.verifier.checkBrowserSession(record, {
            waitUntil,
            feed: 'held-only',
          });
        }
      }

      let check: FeedSweepCheckItem;
      if (feed.ok && refresh === 'succeeded') {
        check = {
          tokenId: token.tokenId,
          kind: 'ok',
          ...(feed.feedHeadAt === undefined ? {} : { verifiedAtMs: feed.feedHeadAt }),
        };
      } else if (!feed.ok && feed.reason === 'revoked_session') {
        check = { tokenId: token.tokenId, kind: 'revoked_session' };
      } else {
        // Unavailable feeds and account blocks neither advance coverage nor permanently revoke.
        continue;
      }
      const checks = checksByService.get(token.service);
      if (checks === undefined) checksByService.set(token.service, [check]);
      else checks.push(check);
    } catch (error) {
      if (refreshing) refresh = 'failed';
      console.warn(
        JSON.stringify({
          event: 'internal_read_proxy.revocation_sweep_token_failed',
          service: token.service,
          error: error instanceof Error ? error.name : 'Error',
        })
      );
    }
  }

  let revoked = 0;
  await Promise.all(
    [...checksByService.entries()].map(async ([service, checks]) => {
      let ledger = ledgerByService.get(service);
      if (ledger === undefined) return;
      for (let start = 0; start < checks.length; start += SWEEP_BATCH_WRITE_SIZE) {
        const batch = checks.slice(start, start + SWEEP_BATCH_WRITE_SIZE);
        try {
          const res = await plainRpcResult(
            ledger.applyFeedSweepBatch(
              {
                service,
                checks: batch,
                ...(nowMs === undefined ? {} : { nowMs }),
              },
              await ledgerAuth(env, ledger, 'applyFeedSweepBatch')
            )
          );
          // Only a batch that changed ledger state can have invalidated cached token metadata.
          // Purging cold rate-limit deadlines once per revoking batch avoids flushing the cache
          // on every routine sweep.
          if (res.revoked > 0) {
            evictTokenIds(batch.map(check => check.tokenId));
          }
          if (res.authFailure !== undefined) {
            ledger = tokenLedgerStub(env, config, service);
            console.warn(
              JSON.stringify({
                event: 'internal_read_proxy.revocation_sweep_failed',
                service,
                error: `do_rpc_auth_${res.authFailure}`,
              })
            );
          }
          revoked += res.revoked;
        } catch (error) {
          // After an RPC exception, later chunks require a fresh stub.
          ledger = tokenLedgerStub(env, config, service);
          console.warn(
            JSON.stringify({
              event: 'internal_read_proxy.revocation_sweep_failed',
              service,
              error: error instanceof Error ? error.name : 'Error',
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
