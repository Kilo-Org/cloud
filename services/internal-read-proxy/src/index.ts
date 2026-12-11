import {
  INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES,
  INTERNAL_READ_PROXY_PATHS,
  INTERNAL_READ_PROXY_SERVICES,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  InternalReadProxyDbExplainRequestSchema,
  InternalReadProxyDbQueryRequestSchema,
  InternalReadProxyListRequestSchema,
  InternalReadProxyMintRequestSchema,
  InternalReadProxyRevokeAllRequestSchema,
  InternalReadProxyRevokeRequestSchema,
  InternalReadProxyRevokeSubjectRequestSchema,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  type InternalReadProxyDbExplainResult,
  type InternalReadProxyDbQueryResult,
  type InternalReadProxyManageResult,
} from '@kilocode/sts-contracts';
import {
  createProxyVerifier,
  extractBearer,
  fetchWebEligibility,
  verifyManageRequest,
  verifyQueryAuthority,
  verifyRevokeSubjectRequest,
  type AuthDeps,
} from './auth';
import { AuditDO } from './audit-do';
import {
  executeReadOnlyExplain,
  executeReadOnlyQuery,
  type ExplainExecutionOutput,
  type QueryExecutionOutput,
} from './db/query';
import { redactSqlPreview } from './db/sql-sanitize';
import { auditShardStub, readConfig, tokenLedgerStub, type Env, type ProxyConfig } from './env';
import { TokenLedgerDO, sha256Hex } from './token-ledger';

export { AuditDO, TokenLedgerDO };

export type HandlerDeps = {
  authDeps?: (env: Env, config: ProxyConfig) => AuthDeps | null;
  executeQuery?: typeof executeReadOnlyQuery;
  executeExplain?: typeof executeReadOnlyExplain;
  nowMs?: () => number;
};

function jsonResponse(body: unknown, status: number, retryAfterSeconds?: number): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  return new Response(JSON.stringify(body), { status, headers });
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

function queryHttpStatus(
  result: InternalReadProxyDbQueryResult | InternalReadProxyDbExplainResult
): number {
  switch (result.status) {
    case 'ok':
      return 200;
    case 'invalid_request':
    case 'query_error':
      return 400;
    case 'unauthorized':
      return 401;
    case 'forbidden':
      return 403;
    case 'timeout':
      return 408;
    case 'response_too_large':
      return 413;
    case 'rate_limited':
      return 429;
    case 'unavailable':
      return 503;
  }
}

async function readBoundedJson(
  request: Request
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 408 | 413; message: string }> {
  const contentLength = request.headers.get('content-length');
  if (
    contentLength !== null &&
    Number(contentLength) > INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES
  ) {
    return { ok: false, status: 413, message: 'request body too large' };
  }
  const reader = request.body?.getReader();
  if (reader === undefined) return { ok: true, value: {} };
  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = Date.now() + 10_000;
  try {
    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 408, message: 'request body read timed out' };
      }
      const timeoutGate = Promise.withResolvers<'timeout'>();
      const timer = setTimeout(() => timeoutGate.resolve('timeout'), remainingMs);
      const step = await Promise.race([reader.read(), timeoutGate.promise]);
      clearTimeout(timer);
      if (step === 'timeout') {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 408, message: 'request body read timed out' };
      }
      if (step.done) break;
      const chunk: unknown = step.value;
      if (!(chunk instanceof Uint8Array)) {
        return { ok: false, status: 400, message: 'invalid request body chunk' };
      }
      total += chunk.byteLength;
      if (total > INTERNAL_READ_PROXY_MAX_REQUEST_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, status: 413, message: 'request body too large' };
      }
      chunks.push(chunk);
    }
  } catch {
    return { ok: false, status: 400, message: 'failed to read request body' };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(combined).trim();
  if (text.length === 0) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, message: 'invalid JSON body' };
  }
}

function queryAuditShard(tokenId: string): 0 | 1 | 2 | 3 {
  let acc = 0;
  for (let i = 0; i < tokenId.length; i += 1) acc = (acc * 31 + tokenId.charCodeAt(i)) & 0xff;
  return (acc & 3) as 0 | 1 | 2 | 3;
}

function buildQueryAuditEvent(
  config: ProxyConfig,
  type:
    | 'ai.kilo.internal_read_proxy.query.admitted'
    | 'ai.kilo.internal_read_proxy.query.executed'
    | 'ai.kilo.internal_read_proxy.query.denied'
    | 'ai.kilo.internal_read_proxy.query.failed',
  outcome: 'success' | 'failure' | 'denied',
  actorId: string,
  attributes: AuditEvent['data']['attributes']
): AuditEvent {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: `kilo:internal-read-proxy:${config.environment}`,
    type,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome,
      actor: { kind: 'user', id: actorId },
      attributes,
    },
  };
}

function defaultAuthDeps(env: Env, config: ProxyConfig): AuthDeps | null {
  const verifier = createProxyVerifier(env, config);
  if (verifier === null) return null;
  return {
    verifier,
    checkWebEligibility: async subject => await fetchWebEligibility(env, config, subject),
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
    return jsonResponse({ status: 'invalid_request', message: 'method not allowed' }, 405);
  }

  const config = readConfig(env);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);
  const authDeps = (deps.authDeps ?? defaultAuthDeps)(env, config);
  if (authDeps === null) {
    return jsonResponse({ status: 'not_configured' }, 503, 30);
  }

  // --- Management endpoints (dual auth: Web STS workload token + UTS passkey staff token) ---
  if (
    url.pathname === INTERNAL_READ_PROXY_PATHS.tokensMint ||
    url.pathname === INTERNAL_READ_PROXY_PATHS.tokensList ||
    url.pathname === INTERNAL_READ_PROXY_PATHS.tokensRevoke ||
    url.pathname === INTERNAL_READ_PROXY_PATHS.tokensRevokeAll
  ) {
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return jsonResponse(
        { status: 'invalid_request', message: bodyRead.message },
        bodyRead.status
      );
    }
    const auth = await verifyManageRequest(request, authDeps.verifier, waitUntil);
    if (!auth.ok) {
      const body: InternalReadProxyManageResult =
        auth.kind === 'unavailable'
          ? { status: 'unavailable', retryAfterSeconds: auth.retryAfterSeconds ?? 15 }
          : { status: auth.kind };
      return jsonResponse(body, manageHttpStatus(body), auth.retryAfterSeconds);
    }
    const ledger = tokenLedgerStub(env, config, 'db');
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensMint) {
      const parsed = InternalReadProxyMintRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return jsonResponse({ status: 'invalid_request', message: 'invalid mint request' }, 400);
      }
      const res = await ledger.mint({
        subject: auth.staff.sub,
        service: parsed.data.service,
        name: parsed.data.name,
        ttlDays: parsed.data.ttlDays,
        permissionGeneration: parsed.data.permissionGeneration,
      });
      return jsonResponse(res, manageHttpStatus(res));
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensList) {
      const parsed = InternalReadProxyListRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return jsonResponse({ status: 'invalid_request', message: 'invalid list request' }, 400);
      }
      const res = await ledger.list({ subject: auth.staff.sub, service: parsed.data.service });
      return jsonResponse(res, manageHttpStatus(res));
    }
    if (url.pathname === INTERNAL_READ_PROXY_PATHS.tokensRevoke) {
      const parsed = InternalReadProxyRevokeRequestSchema.safeParse(bodyRead.value);
      if (!parsed.success) {
        return jsonResponse({ status: 'invalid_request', message: 'invalid revoke request' }, 400);
      }
      const res = await ledger.revoke({
        subject: auth.staff.sub,
        tokenId: parsed.data.tokenId,
        service: 'db',
      });
      return jsonResponse(res, manageHttpStatus(res));
    }
    const parsed = InternalReadProxyRevokeAllRequestSchema.safeParse(bodyRead.value);
    if (!parsed.success) {
      return jsonResponse(
        { status: 'invalid_request', message: 'invalid revoke-all request' },
        400
      );
    }
    const res = await ledger.revokeAll({
      subject: auth.staff.sub,
      service: parsed.data.service ?? 'db',
    });
    return jsonResponse(res, manageHttpStatus(res));
  }

  // --- Demotion / offboarding revocation hook (Web STS workload token only) ---
  if (url.pathname === INTERNAL_READ_PROXY_PATHS.subjectsRevoke) {
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return jsonResponse(
        { status: 'invalid_request', message: bodyRead.message },
        bodyRead.status
      );
    }
    const auth = await verifyRevokeSubjectRequest(request, authDeps.verifier, waitUntil);
    if (!auth.ok) {
      const body: InternalReadProxyManageResult =
        auth.kind === 'unavailable'
          ? { status: 'unavailable', retryAfterSeconds: auth.retryAfterSeconds ?? 15 }
          : { status: 'identity_rejected' };
      return jsonResponse(body, manageHttpStatus(body), auth.retryAfterSeconds);
    }
    const parsed = InternalReadProxyRevokeSubjectRequestSchema.safeParse(bodyRead.value);
    if (!parsed.success) {
      return jsonResponse(
        { status: 'invalid_request', message: 'invalid revoke-subject request' },
        400
      );
    }
    const ledger = tokenLedgerStub(env, config, 'db');
    const res = await ledger.revokeSubject('db', parsed.data);
    return jsonResponse(res, manageHttpStatus(res));
  }

  // --- Data-plane query / explain routes (`Bearer kilo_irp_db_...`) ---
  if (
    url.pathname === INTERNAL_READ_PROXY_PATHS.dbQuery ||
    url.pathname === INTERNAL_READ_PROXY_PATHS.dbExplain
  ) {
    const isExplain = url.pathname === INTERNAL_READ_PROXY_PATHS.dbExplain;
    const rawToken = extractBearer(request, 'authorization');
    if (rawToken === null || !INTERNAL_READ_PROXY_TOKEN_PATTERN.test(rawToken)) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    // Read and validate the bounded request body BEFORE checking ledger/feed/eligibility so a
    // slow-dripped body cannot hold a stale authorization decision past revocation or demotion.
    const bodyRead = await readBoundedJson(request);
    if (!bodyRead.ok) {
      return jsonResponse(
        { status: 'invalid_request', message: bodyRead.message },
        bodyRead.status
      );
    }
    const parsed = isExplain
      ? InternalReadProxyDbExplainRequestSchema.safeParse(bodyRead.value)
      : InternalReadProxyDbQueryRequestSchema.safeParse(bodyRead.value);
    if (!parsed.success) {
      return jsonResponse({ status: 'invalid_request', message: 'invalid DB query body' }, 400);
    }

    const tokenHash = await sha256Hex(rawToken);
    const ledger = tokenLedgerStub(env, config, 'db');
    const nowMs = deps.nowMs?.();
    const authToken = await ledger.authenticateAndConsumeRate({
      tokenHash,
      service: 'db',
      ...(nowMs === undefined ? {} : { nowMs }),
    });
    if (authToken.status === 'unauthorized') {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    if (authToken.status === 'rate_limited') {
      return jsonResponse(authToken, 429, authToken.retryAfterSeconds);
    }
    const shard = queryAuditShard(authToken.tokenId);
    const auditDo = auditShardStub(env, config, shard);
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
        await ledger
          .revokeTokenFromFeed({
            tokenId: authToken.tokenId,
            service: 'db',
            reason: 'revoked_session',
            ...(nowMs === undefined ? {} : { nowMs }),
          })
          .catch(() => undefined);
      }
      await auditDo
        .record(
          shard,
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.denied',
            'denied',
            authToken.subject,
            {
              service: 'db',
              tokenId: authToken.tokenId,
              operation: isExplain ? 'explain' : 'query',
              reason: authority.reason ?? authority.kind,
            }
          )
        )
        .catch(() => undefined);
      const body =
        authority.kind === 'forbidden'
          ? { status: 'forbidden', reason: authority.reason ?? 'forbidden' }
          : { status: 'unauthorized' };
      return jsonResponse(body, authority.kind === 'forbidden' ? 403 : 401);
    }
    // Enforce continuous UTS feed coverage (<60m gap < 70m UTS retention): fail closed if a feed
    // outage or missed sweep window could have allowed a UTS-only cutoff to age out unobserved.
    const coverage = await ledger.recordTokenFeedCheck({
      tokenId: authToken.tokenId,
      service: 'db',
      ...(authority.feedHeadAt === undefined ? {} : { verifiedAtMs: authority.feedHeadAt }),
      ...(nowMs === undefined ? {} : { nowMs }),
    });
    if (coverage.status !== 'ok') {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    const connectionString = env.DB_REPLICA?.connectionString;
    if (!connectionString) {
      return jsonResponse({ status: 'unavailable', retryAfterSeconds: 30 }, 503, 30);
    }

    const sqlSha256 = await sha256Hex(parsed.data.sql);
    const sqlLength = new TextEncoder().encode(parsed.data.sql).byteLength;
    const sqlPreview = redactSqlPreview(parsed.data.sql);
    const operation = isExplain ? 'explain' : 'query';

    // Acquire per-subject concurrency slot BEFORE persisting `query.admitted` so a 429 refusal
    // never records a successful admission for SQL that did not run.
    const lease = await ledger.acquireConcurrencyLease({ subject: authToken.subject });
    if (lease.status === 'rate_limited') {
      return jsonResponse(lease, 429, lease.retryAfterSeconds);
    }
    let exec: QueryExecutionOutput | ExplainExecutionOutput;
    try {
      // Fail-closed pre-execution admission audit: never dispatch SQL without an audit record.
      try {
        await auditDo.record(
          shard,
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.admitted',
            'success',
            authToken.subject,
            {
              service: 'db',
              tokenId: authToken.tokenId,
              operation,
              sqlSha256,
              sqlLength,
              sqlPreview,
            }
          )
        );
      } catch {
        return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
      }

      // Bound DB execution strictly inside the remaining concurrency lease (2s safety margin).
      const hardDeadlineMs = lease.expiresAtMs - 2_000;
      if (hardDeadlineMs - Date.now() <= 1_000) {
        const res: InternalReadProxyDbQueryResult = { status: 'timeout' };
        exec = { result: res, bytesOut: new TextEncoder().encode(JSON.stringify(res)).byteLength };
      } else {
        exec = isExplain
          ? await (deps.executeExplain ?? executeReadOnlyExplain)(connectionString, parsed.data, {
              hardDeadlineMs,
            })
          : await (deps.executeQuery ?? executeReadOnlyQuery)(connectionString, parsed.data, {
              hardDeadlineMs,
            });
      }
    } finally {
      await ledger
        .releaseConcurrencyLease({ subject: authToken.subject, leaseId: lease.leaseId })
        .catch(() => undefined);
    }
    const auditType =
      exec.result.status === 'ok'
        ? 'ai.kilo.internal_read_proxy.query.executed'
        : 'ai.kilo.internal_read_proxy.query.failed';
    const outcome = exec.result.status === 'ok' ? 'success' : 'failure';

    // Fail-closed post-execution audit before disclosing query results.
    try {
      await auditDo.record(
        shard,
        buildQueryAuditEvent(config, auditType, outcome, authToken.subject, {
          service: 'db',
          tokenId: authToken.tokenId,
          operation,
          sqlSha256,
          sqlLength,
          sqlPreview,
          resultStatus: exec.result.status,
          bytesOut: exec.bytesOut,
          ...(exec.result.status === 'ok' && 'rowCount' in exec.result
            ? {
                durationMs: exec.result.durationMs,
                rowCount: exec.result.rowCount,
                truncated: exec.result.truncated,
              }
            : exec.result.status === 'ok'
              ? { durationMs: exec.result.durationMs }
              : {}),
        })
      );
    } catch {
      return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
    }

    const retryAfter =
      exec.result.status === 'unavailable' || exec.result.status === 'rate_limited'
        ? exec.result.retryAfterSeconds
        : undefined;
    return jsonResponse(exec.result, queryHttpStatus(exec.result), retryAfter);
  }

  return jsonResponse({ status: 'invalid_request', message: 'not found' }, 404);
}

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
  for (const service of INTERNAL_READ_PROXY_SERVICES) {
    const ledger = tokenLedgerStub(env, config, service);
    const active = await ledger.listActiveTokensForRevocationSweep(
      nowMs === undefined ? {} : { nowMs }
    );
    for (const token of active) {
      checked += 1;
      const feed = await authDeps.verifier.checkBrowserSession(
        {
          sub: token.subject,
          sid: token.tokenId,
          issuedAt: Math.floor(token.createdAt / 1000),
        },
        { waitUntil, feed: 'refresh' }
      );
      if (feed.ok) {
        const coverage = await ledger.recordTokenFeedCheck({
          tokenId: token.tokenId,
          service,
          ...(feed.feedHeadAt === undefined ? {} : { verifiedAtMs: feed.feedHeadAt }),
          ...(nowMs === undefined ? {} : { nowMs }),
        });
        if (coverage.status === 'revoked_coverage_gap') revoked += 1;
      } else if (feed.reason === 'revoked_session') {
        const res = await ledger.revokeTokenFromFeed({
          tokenId: token.tokenId,
          service,
          reason: 'revoked_session',
          ...(nowMs === undefined ? {} : { nowMs }),
        });
        if (res.revoked) revoked += 1;
      }
      // On 503 `revocation_unavailable` or `account_blocked`, intentionally neither advance
      // `feed_verified` nor permanently revoke: a brief outage retries on the next 5m tick,
      // a >60m blindness window fails closed on the next check, and stale pre-unblock
      // `account_blocked` snapshots cannot destroy freshly minted post-unblock tokens.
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
