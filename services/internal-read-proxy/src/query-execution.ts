import {
  INTERNAL_READ_PROXY_QUERY_AUDIT_SHARD_COUNT,
  type INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX,
  internalReadProxyAuditSource,
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  type AuditEvent,
  type InternalReadProxyAuditEventType,
  type InternalReadProxyKnownService,
  type InternalReadProxyQueryAuditShard,
} from '@kilocode/sts-contracts';
import type { ProxyConfig } from './env';
import { LEASE_HARD_DEADLINE_MARGIN_MS } from './token-ledger';
import { currentTraceContext, traceLogFields } from './trace';
import {
  boundedAuditErrorCode,
  encodeRouteOutput,
  type RouteConnectionRefusal,
  type RouteExecutionOutput,
  type RouteExecutor,
} from './routes';

/** JSON response with no-store caching; `retry-after` when the caller supplies a delay. */
export function jsonResponse(body: unknown, status: number, retryAfterSeconds?: number): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (retryAfterSeconds !== undefined) headers['retry-after'] = String(retryAfterSeconds);
  return new Response(JSON.stringify(body), { status, headers });
}

function serviceResponse(output: RouteExecutionOutput): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  if (output.retryAfterSeconds !== undefined) {
    headers['retry-after'] = String(output.retryAfterSeconds);
  }
  return new Response(output.encodedBody, {
    status: output.httpStatus,
    headers,
  });
}

export function queryAuditShard(tokenId: string): InternalReadProxyQueryAuditShard {
  let acc = 0;
  for (let i = 0; i < tokenId.length; i += 1) acc = (acc * 31 + tokenId.charCodeAt(i)) & 0xff;
  return (acc % INTERNAL_READ_PROXY_QUERY_AUDIT_SHARD_COUNT) as InternalReadProxyQueryAuditShard;
}

type QueryAuditEventType = Extract<
  InternalReadProxyAuditEventType,
  `${typeof INTERNAL_READ_PROXY_AUDIT_EVENT_TYPE_PREFIX}query.${string}`
>;

export function buildQueryAuditEvent(
  config: ProxyConfig,
  type: QueryAuditEventType,
  outcome: 'success' | 'failure' | 'denied',
  actor: AuditEvent['data']['actor'],
  attributes: AuditEvent['data']['attributes']
): AuditEvent {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: internalReadProxyAuditSource(config.environment),
    type,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome,
      actor,
      attributes,
    },
  };
}

export type PreparedDispatch =
  | { kind: 'ready'; executor: RouteExecutor; requestAttributes: AuditEvent['data']['attributes'] }
  | { kind: 'refused'; refusal: RouteConnectionRefusal };

type RunAdmittedQueryInput = {
  config: ProxyConfig;
  service: InternalReadProxyKnownService;
  operation: string;
  actor: AuditEvent['data']['actor'];
  auditTokenId: string;
  lease: { expiresAtMs: number; admittedRecorded?: true };
  dispatch: PreparedDispatch;
  recordAudit: (event: AuditEvent) => Promise<void>;
  releaseLease: (
    outcomeEvent: AuditEvent | null,
    options?: { retainLease?: boolean }
  ) => Promise<{ outcomeRecorded: boolean; live?: boolean }>;
  /** Keeps deferred post-response work (lease release after transport teardown) alive. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Re-checks the caller's authority once a successful result is ready to disclose. */
  reverifyAuthority?: () => Promise<{ ok: true } | { ok: false; refuse: () => Promise<Response> }>;
  /** Clock override for lease deadline checks; production uses the current time. */
  nowMs?: number;
};

function boundedErrorName(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) {
    return error.name;
  }
  return 'Error';
}

function failureErrorCodeAttribute(errorCode: unknown): AuditEvent['data']['attributes'] {
  const bounded = boundedAuditErrorCode(errorCode);
  return bounded === undefined ? {} : { errorCode: bounded };
}

async function execute(
  executor: RouteExecutor,
  expiresAtMs: number,
  service: InternalReadProxyKnownService,
  operation: string,
  nowMs?: number
): Promise<RouteExecutionOutput> {
  const hardDeadlineMs = expiresAtMs - LEASE_HARD_DEADLINE_MARGIN_MS;
  if (hardDeadlineMs - (nowMs ?? Date.now()) <= 1_000) {
    return encodeRouteOutput({ status: 'timeout' }, undefined, '57014');
  }
  try {
    return await executor({ hardDeadlineMs });
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'irp.query.execution_failed',
        service,
        operation,
        error: boundedErrorName(error),
        ...traceLogFields(currentTraceContext()),
      })
    );
    return encodeRouteOutput(
      { status: 'unavailable', retryAfterSeconds: 30 },
      undefined,
      boundedErrorName(error)
    );
  }
}

/** Dispatches only after durable admission, and discloses results only after durable outcome audit. */
export async function runAdmittedQuery(input: RunAdmittedQueryInput): Promise<Response> {
  const { config, service, operation, actor, auditTokenId, lease, dispatch } = input;
  const attributes = { service, tokenId: auditTokenId, operation };
  let released = false;
  let teardown: Promise<unknown> | undefined;
  let finalReleaseScheduled = false;
  const deferLeaseRelease = (): boolean => teardown !== undefined && input.waitUntil !== undefined;
  const scheduleFinalLeaseRelease = (): void => {
    const pendingTeardown = teardown;
    const waitUntil = input.waitUntil;
    if (pendingTeardown === undefined || waitUntil === undefined || finalReleaseScheduled) {
      return;
    }
    finalReleaseScheduled = true;
    const finalize = pendingTeardown
      .catch(() => undefined)
      .then(async () => {
        try {
          await input.releaseLease(null);
        } catch {
          // The lease TTL still frees the slot if the ledger is unavailable.
        }
      });
    waitUntil(finalize);
  };
  const auditAndRelease = async (
    event: AuditEvent | null
  ): Promise<{ auditOk: boolean; deliver: boolean }> => {
    released = true;
    let outcomeDurable = event === null;
    try {
      let live: boolean | undefined;
      const releaseOptions = deferLeaseRelease() ? { retainLease: true } : undefined;
      try {
        const releasedLease = await input.releaseLease(event, releaseOptions);
        live = releasedLease.live;
        if (releasedLease.outcomeRecorded) {
          outcomeDurable = true;
          return { auditOk: true, deliver: live !== false };
        }
      } catch {
        // The lease expires on its own; a required outcome still needs a durable fallback write.
      }
      if (event === null) return { auditOk: true, deliver: live !== false };
      try {
        await input.recordAudit(event);
      } catch {
        return { auditOk: false, deliver: false };
      }
      outcomeDurable = true;
      // Release the concurrency slot only after the fallback outcome audit is durable, and
      // re-check liveness there: uncertainty on the fallback path refuses delivery.
      try {
        const followUp = await input.releaseLease(null, releaseOptions);
        return { auditOk: true, deliver: followUp.live !== false };
      } catch {
        return { auditOk: true, deliver: false };
      }
    } finally {
      if (outcomeDurable) scheduleFinalLeaseRelease();
    }
  };

  try {
    if (dispatch.kind === 'refused') {
      const { refusal } = dispatch;
      if (refusal.status !== 'forbidden') {
        await auditAndRelease(null);
        return serviceResponse(encodeRouteOutput(refusal));
      }
      const { reason, target } = refusal;
      const { auditOk } = await auditAndRelease(
        buildQueryAuditEvent(config, 'ai.kilo.internal_read_proxy.query.denied', 'denied', actor, {
          ...attributes,
          reason,
          ...(target === undefined ? {} : { target }),
        })
      );
      if (!auditOk) {
        return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
      }
      return serviceResponse(encodeRouteOutput({ status: 'forbidden', reason }));
    }

    const requestAttributes = { ...attributes, ...dispatch.requestAttributes };
    if (lease.admittedRecorded !== true) {
      await auditAndRelease(
        buildQueryAuditEvent(config, 'ai.kilo.internal_read_proxy.query.failed', 'failure', actor, {
          ...requestAttributes,
          resultStatus: 'unavailable',
          bytesOut: 0,
        })
      );
      return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
    }

    // The executor keeps only the encoded body and small audit/HTTP fields.
    const output = await execute(
      dispatch.executor,
      lease.expiresAtMs,
      service,
      operation,
      input.nowMs
    );
    teardown = output.teardown;
    if (teardown !== undefined && input.waitUntil === undefined) {
      // Without a post-response lifetime hook, hold the lease until teardown actually finishes.
      await teardown.catch(() => undefined);
      teardown = undefined;
    }
    const completion = auditAndRelease(
      buildQueryAuditEvent(
        config,
        output.status === 'ok'
          ? 'ai.kilo.internal_read_proxy.query.executed'
          : 'ai.kilo.internal_read_proxy.query.failed',
        output.status === 'ok' ? 'success' : 'failure',
        actor,
        {
          ...requestAttributes,
          resultStatus: output.status,
          bytesOut: output.encodedBody.byteLength,
          ...(output.status === 'ok'
            ? {
                durationMs: output.durationMs,
                ...(output.rowCount === undefined ? {} : { rowCount: output.rowCount }),
                ...(output.truncated === undefined ? {} : { truncated: output.truncated }),
              }
            : failureErrorCodeAttribute(output.errorCode)),
        }
      )
    );
    const [{ auditOk, deliver }, authority] = await Promise.all([
      completion,
      output.status === 'ok' && input.reverifyAuthority !== undefined
        ? input.reverifyAuthority()
        : undefined,
    ]);
    // A token revoked (or generation-fenced) while the query ran loses its output even
    // though the outcome audit is durable.
    if (auditOk && output.status === 'ok' && !deliver) {
      return jsonResponse({ status: 'unauthorized' }, 401);
    }
    // Access withdrawn while the query ran (or no longer provable) withholds the output too.
    if (auditOk && authority?.ok === false) return await authority.refuse();
    return auditOk
      ? serviceResponse(output)
      : jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
  } finally {
    if (!released) await auditAndRelease(null);
  }
}
