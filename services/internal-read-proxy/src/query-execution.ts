import {
  OCSF_API_ACTIVITY,
  OCSF_CLASS,
  serviceResultHttpStatus,
  type AuditEvent,
  type InternalReadProxyKnownService,
  type InternalReadProxyServiceError,
} from '@kilocode/sts-contracts';
import type { Env, ProxyConfig } from './env';
import {
  encodeRouteOutput,
  type QueryPrincipal,
  type RouteConnectionRefusal,
  type RouteDeps,
  type RouteExecutionOutput,
  type RouteExecutor,
  type RouteRequest,
  type RouteResult,
  type WaitUntil,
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

function retryAfterOf(result: RouteResult): number | undefined {
  return result.status === 'unavailable' || result.status === 'rate_limited'
    ? result.retryAfterSeconds
    : undefined;
}

export function serviceResponse(output: RouteExecutionOutput): Response {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  };
  const retryAfter = retryAfterOf(output.result);
  if (retryAfter !== undefined) headers['retry-after'] = String(retryAfter);
  return new Response(output.encodedBody, {
    status: serviceResultHttpStatus(output.result),
    headers,
  });
}

export function queryAuditShard(tokenId: string): 0 | 1 | 2 | 3 {
  let acc = 0;
  for (let i = 0; i < tokenId.length; i += 1) acc = (acc * 31 + tokenId.charCodeAt(i)) & 0xff;
  return (acc & 3) as 0 | 1 | 2 | 3;
}

export function buildQueryAuditEvent(
  config: ProxyConfig,
  type:
    | 'ai.kilo.internal_read_proxy.query.admitted'
    | 'ai.kilo.internal_read_proxy.query.executed'
    | 'ai.kilo.internal_read_proxy.query.denied'
    | 'ai.kilo.internal_read_proxy.query.failed',
  outcome: 'success' | 'failure' | 'denied',
  actor: AuditEvent['data']['actor'],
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
      actor,
      attributes,
    },
  };
}

/**
 * Result of the pre-dispatch confirmation. `ok` with `admittedRecorded` means the caller already
 * committed the admitted audit event atomically (the admin ledger path); without it the executor
 * records the event fail-closed and reconfirms. `expired` is the workload credential-expiry check.
 */
export type ConfirmDispatchResult =
  | { status: 'ok'; admittedRecorded?: true }
  | { status: 'revoked' }
  | { status: 'expired' }
  | { status: 'unavailable' };

/** Tagged result of the connect-admit-dispatch sequence after ledger admission. */
type DispatchOutcome =
  | { kind: 'refused'; refusal: RouteConnectionRefusal }
  | { kind: 'revoked' }
  | { kind: 'expired'; requestAttributes: Record<string, unknown> }
  | { kind: 'unavailable'; requestAttributes: Record<string, unknown> }
  | {
      kind: 'executed';
      requestAttributes: Record<string, unknown>;
      output: RouteExecutionOutput;
    };

export type PreAdmittedDispatch =
  | {
      kind: 'ready';
      executor: RouteExecutor;
      requestAttributes: Record<string, unknown>;
      admittedRecorded: boolean;
    }
  | {
      kind: 'refused';
      refusal: RouteConnectionRefusal;
    };

export type RunAdmittedQueryInput = {
  config: ProxyConfig;
  env: Env;
  deps: RouteDeps;
  waitUntil: WaitUntil;
  routeRequest: RouteRequest;
  service: InternalReadProxyKnownService;
  operation: string;
  actor: AuditEvent['data']['actor'];
  auditTokenId: string;
  principal: QueryPrincipal;
  lease: { leaseId: string; expiresAtMs: number };
  /** Present when connect, audit metadata, and admission already ran before `runAdmittedQuery`. */
  preAdmitted?: PreAdmittedDispatch;
  confirmDispatch: (admittedEvent: AuditEvent) => Promise<ConfirmDispatchResult>;
  reconfirmDispatch: () => Promise<ConfirmDispatchResult>;
  recordAudit: (event: AuditEvent) => Promise<void>;
  /**
   * Releases the concurrency lease and optionally commits the outcome audit event atomically in
   * the same ledger transaction. Returning `{ outcomeRecorded: true }` skips the fallback AuditDO
   * call; returning `void` or `{ outcomeRecorded: false }` falls back fail-closed to `recordAudit`.
   */
  releaseLease: (
    outcomeEvent: AuditEvent | null
  ) => Promise<{ outcomeRecorded?: boolean } | void> | void;
};

/**
 * Shared post-admission executor for the admin-token and workload paths. Preserves every
 * fail-closed guarantee of the original inline flow: the `admitted` audit commits before dispatch
 * (a failed write answers 503 and never executes), an expired/revoked credential aborts before
 * dispatch with an audited `query.denied`, the `executed`/`failed` audit lands before results are
 * disclosed, and the concurrency lease is released in `finally` (overlapped with the outcome audit).
 */
export async function runAdmittedQuery(input: RunAdmittedQueryInput): Promise<Response> {
  const {
    config,
    env,
    deps,
    waitUntil,
    routeRequest,
    service,
    operation,
    actor,
    auditTokenId,
    principal,
    lease,
    preAdmitted,
    confirmDispatch,
    reconfirmDispatch,
    recordAudit,
    releaseLease,
  } = input;
  // The lease is released exactly once: the first caller (the outcome audit or `finally`)
  // starts the single release and every later caller awaits the same promise.
  let releaseOnce: Promise<boolean> | null = null;
  const releaseSafely = (outcomeEvent: AuditEvent | null): Promise<boolean> => {
    releaseOnce ??= (async () => {
      try {
        const res = await releaseLease(outcomeEvent);
        return res !== undefined && res.outcomeRecorded === true;
      } catch {
        // Lease release is best-effort: the ledger lease expires on its own TTL.
        return false;
      }
    })();
    return releaseOnce;
  };

  // Releases the concurrency lease and commits the outcome audit atomically in one ledger RPC
  // when the DO supports it, falling back fail-closed to `recordAudit` (AuditDO) on older DOs or
  // ledger audit failure. Returns false only when a required audit record failed.
  const auditAndRelease = async (event: AuditEvent | null): Promise<boolean> => {
    const recordedInLedger = await releaseSafely(event);
    if (event === null || recordedInLedger) return true;
    try {
      await recordAudit(event);
      return true;
    } catch {
      return false;
    }
  };

  const runDispatch = async (): Promise<DispatchOutcome> => {
    let executor: RouteExecutor | RouteConnectionRefusal;
    let requestAttributes: Record<string, unknown>;
    let admittedAlreadyRecorded = false;
    if (preAdmitted !== undefined) {
      if (preAdmitted.kind === 'refused') {
        return { kind: 'refused', refusal: preAdmitted.refusal };
      }
      executor = preAdmitted.executor;
      requestAttributes = preAdmitted.requestAttributes;
      admittedAlreadyRecorded = preAdmitted.admittedRecorded;
    } else {
      try {
        executor = await routeRequest.connect(env, deps, waitUntil, principal);
      } catch {
        return { kind: 'refused', refusal: { status: 'unavailable', retryAfterSeconds: 30 } };
      }
      if (typeof executor !== 'function') return { kind: 'refused', refusal: executor };
      try {
        requestAttributes = await routeRequest.buildAuditMetadata();
      } catch {
        return { kind: 'refused', refusal: { status: 'unavailable', retryAfterSeconds: 30 } };
      }
    }
    if (!admittedAlreadyRecorded) {
      // Fail-closed admission: the admitted event commits atomically with dispatch confirmation
      // inside the ledger, so a revoked token or a failed ledger write never dispatches unaudited.
      const admittedEvent = buildQueryAuditEvent(
        config,
        'ai.kilo.internal_read_proxy.query.admitted',
        'success',
        actor,
        { service, tokenId: auditTokenId, operation, ...requestAttributes }
      );
      let first: ConfirmDispatchResult;
      try {
        first = await confirmDispatch(admittedEvent);
      } catch {
        return { kind: 'unavailable', requestAttributes };
      }
      if (first.status === 'expired') return { kind: 'expired', requestAttributes };
      if (first.status === 'unavailable') return { kind: 'unavailable', requestAttributes };
      if (first.status !== 'ok') return { kind: 'revoked' };
      // Mixed-version rolling deploy guard: an older TokenLedgerDO ignores `admittedEvent` and
      // omits `admittedRecorded`, so fall back to `AuditDO.record` fail-closed and reconfirm
      // dispatch afterwards so a revocation during the fallback wait still aborts execution.
      if (first.admittedRecorded !== true) {
        try {
          await recordAudit(admittedEvent);
          const second = await reconfirmDispatch();
          if (second.status === 'expired') return { kind: 'expired', requestAttributes };
          if (second.status === 'unavailable') return { kind: 'unavailable', requestAttributes };
          if (second.status !== 'ok') return { kind: 'revoked' };
        } catch {
          return { kind: 'unavailable', requestAttributes };
        }
      }
    } else if (principal.kind === 'workload') {
      // Zero-RPC local expiry recheck immediately before executor invocation so a workload JWT
      // that expired while awaiting admission or alarm scheduling never touches upstream.
      // Admin tokens need no extra hop here: their atomic ledger admission ran immediately before
      // `runAdmittedQuery` with zero intervening network await and no separate local expiry clock.
      let recheck: ConfirmDispatchResult;
      try {
        recheck = await reconfirmDispatch();
      } catch {
        return { kind: 'unavailable', requestAttributes };
      }
      if (recheck.status === 'expired') return { kind: 'expired', requestAttributes };
      if (recheck.status === 'unavailable') return { kind: 'unavailable', requestAttributes };
      if (recheck.status !== 'ok') return { kind: 'revoked' };
    }
    const hardDeadlineMs = lease.expiresAtMs - 2_000;
    if (hardDeadlineMs - Date.now() <= 1_000) {
      const res: InternalReadProxyServiceError = { status: 'timeout' };
      return { kind: 'executed', requestAttributes, output: encodeRouteOutput(res) };
    }
    try {
      return {
        kind: 'executed',
        requestAttributes,
        output: await executor({ hardDeadlineMs }),
      };
    } catch {
      const res: InternalReadProxyServiceError = {
        status: 'unavailable',
        retryAfterSeconds: 30,
      };
      return { kind: 'executed', requestAttributes, output: encodeRouteOutput(res) };
    }
  };

  try {
    const dispatch = await runDispatch();
    switch (dispatch.kind) {
      case 'refused': {
        const { refusal } = dispatch;
        if (refusal.status === 'forbidden') {
          const { reason, target } = refusal;
          await auditAndRelease(
            buildQueryAuditEvent(
              config,
              'ai.kilo.internal_read_proxy.query.denied',
              'denied',
              actor,
              {
                service,
                tokenId: auditTokenId,
                operation,
                reason,
                ...(target === undefined ? {} : { target }),
              }
            )
          );
          return serviceResponse(encodeRouteOutput({ status: 'forbidden', reason }));
        }
        await auditAndRelease(null);
        return serviceResponse(encodeRouteOutput(refusal));
      }
      case 'revoked': {
        await auditAndRelease(
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.denied',
            'denied',
            actor,
            {
              service,
              tokenId: auditTokenId,
              operation,
              reason: 'revoked_before_dispatch',
            }
          )
        );
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      case 'expired': {
        await auditAndRelease(
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.denied',
            'denied',
            actor,
            {
              service,
              tokenId: auditTokenId,
              operation,
              reason: 'credential_expired',
            }
          )
        );
        return jsonResponse({ status: 'unauthorized' }, 401);
      }
      case 'unavailable': {
        await auditAndRelease(
          buildQueryAuditEvent(
            config,
            'ai.kilo.internal_read_proxy.query.failed',
            'failure',
            actor,
            {
              service,
              tokenId: auditTokenId,
              operation,
              ...dispatch.requestAttributes,
              resultStatus: 'unavailable',
              bytesOut: 0,
            }
          )
        );
        return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
      }
      case 'executed': {
        const { output, requestAttributes } = dispatch;
        const { result } = output;
        // Fail-closed post-execution audit before disclosing results, overlapped with lease release.
        const auditOk = await auditAndRelease(
          buildQueryAuditEvent(
            config,
            result.status === 'ok'
              ? 'ai.kilo.internal_read_proxy.query.executed'
              : 'ai.kilo.internal_read_proxy.query.failed',
            result.status === 'ok' ? 'success' : 'failure',
            actor,
            {
              service,
              tokenId: auditTokenId,
              operation,
              ...requestAttributes,
              resultStatus: result.status,
              bytesOut: output.bytesOut,
              ...(result.status === 'ok'
                ? {
                    durationMs: result.durationMs,
                    ...(result.rowCount === undefined ? {} : { rowCount: result.rowCount }),
                    ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
                  }
                : {}),
            }
          )
        );
        if (!auditOk) {
          return jsonResponse({ status: 'unavailable', retryAfterSeconds: 10 }, 503, 10);
        }
        return serviceResponse(output);
      }
    }
  } finally {
    await releaseSafely(null);
  }
}
