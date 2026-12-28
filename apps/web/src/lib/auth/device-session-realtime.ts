import 'server-only';

import {
  EVENT_SERVICE_PRODUCTION_ORIGIN,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE,
  STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
} from '@kilocode/sts-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import {
  invalidateDeviceSession,
  invalidateDeviceSessionsForUser,
} from '@kilocode/web-shared/lib/auth/device-session-cache';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  resolveServiceSenderAuth,
  ServiceSenderCredentialError,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import {
  claimDueDeviceSessionRealtimeCloses,
  DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS,
  enqueueDeviceSessionRealtimeCloses,
  markDeviceSessionRealtimeCloseDelivered,
  markDeviceSessionRealtimeCloseFailed,
  markDeviceSessionRealtimeCloseRetryOrFailed,
  type DeviceSessionRealtimeCloseEnqueueInput,
  type DeviceSessionRealtimeCloseReceiver,
  type RealtimeCloseReason,
} from '@kilocode/db/device-session-realtime-outbox';
import type { DeviceSessionRealtimeCloseRow } from '@kilocode/db/schema';
import {
  fetchWithinBudget,
  ServiceFetchTimeoutError,
  untilAborted,
} from '@/lib/bounded-service-fetch';
import {
  DEVICE_CLOSE_BATCH_LIMIT,
  DEVICE_CLOSE_PATH,
  deviceCloseBatchResult,
  deviceCloseSingleBody,
} from '@kilocode/worker-utils/device-session-close';
import { runAfterResponse } from '@/lib/after-response';

type Revocation = { kiloUserId: string; deviceSessionId?: string };

function httpBaseUrl(value: string): string {
  return value.replace(/^ws(s?):/, 'http$1:').replace(/\/$/, '');
}

const targets: Record<
  DeviceSessionRealtimeCloseReceiver,
  {
    request:
      | typeof STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE
      | typeof STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE;
    productionOrigin: string;
    url: () => string | undefined;
  }
> = {
  'session-ingest': {
    request: STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
    productionOrigin: SESSION_INGEST_PRODUCTION_ORIGIN,
    url: () => SESSION_INGEST_WORKER_URL,
  },
  'event-service': {
    request: STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE,
    productionOrigin: EVENT_SERVICE_PRODUCTION_ORIGIN,
    url: () => getEnvVariable('NEXT_PUBLIC_EVENT_SERVICE_URL'),
  },
};
type Receiver = DeviceSessionRealtimeCloseReceiver;
const receivers = DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS;

export type { RealtimeCloseReason };

/** Discriminated result of one realtime-close send attempt. */
export type SendCloseOutcome =
  | { kind: 'confirmed' }
  | { kind: 'retryable'; reason: RealtimeCloseReason }
  | { kind: 'terminal'; reason: RealtimeCloseReason };

export type UnconfirmedDeviceClosures = Record<Receiver, number>;
export const BULK_DEVICE_CLOSE_BUDGET_MS = 12_000;
const WEB_CLOSE_REQUEST_BUDGET_MS = 5_000;
const WEB_CLOSE_BATCH_CONCURRENCY = 5;

export function emptyUnconfirmedDeviceClosures(): UnconfirmedDeviceClosures {
  return Object.fromEntries(receivers.map(receiver => [receiver, 0])) as UnconfirmedDeviceClosures;
}

function isReceiver(value: string): value is Receiver {
  return (DEVICE_SESSION_REALTIME_CLOSE_RECEIVERS as readonly string[]).includes(value);
}

export function accumulateUnconfirmedDeviceClosures(
  total: UnconfirmedDeviceClosures,
  batch: UnconfirmedDeviceClosures
): void {
  for (const receiver of receivers) total[receiver] += batch[receiver];
}

/**
 * Enqueues unconfirmed closes into the durable outbox, best-effort: a failed
 * enqueue logs a fixed reason and returns null instead of throwing into the
 * revocation path, whose return counts must survive. The cron drainer is
 * not the only safety net — the immediate-send counts stay authoritative.
 * Returns the number of newly inserted rows (0 can mean every tuple already
 * has an active row), or null when the insert itself failed, so callers that
 * rely on the outbox for durability can fall back to a direct send.
 */
async function enqueueClosesBestEffort(
  inputs: readonly DeviceSessionRealtimeCloseEnqueueInput[]
): Promise<number | null> {
  if (inputs.length === 0) return 0;
  try {
    const inserted = await enqueueDeviceSessionRealtimeCloses(db, inputs);
    return inserted.length;
  } catch {
    console.error(
      JSON.stringify({
        event: 'device_session_realtime_close_enqueue_failed',
        reason: 'enqueue_failed',
        count: inputs.length,
      })
    );
    return null;
  }
}

async function sendClose(
  target: Receiver,
  body: object,
  signal: AbortSignal,
  count?: number
): Promise<{ outcome: SendCloseOutcome; unconfirmed: number }> {
  const { request, productionOrigin, url } = targets[target];
  const receiver = httpBaseUrl(url() ?? '');
  const sender = resolveServiceSenderAuth({
    auth: 'sts',
    url: receiver,
    productionOrigin,
    runtime: process.env,
  });
  function failure(
    reason: RealtimeCloseReason,
    kind: 'retryable' | 'terminal',
    status?: number
  ): { outcome: SendCloseOutcome; unconfirmed: number } {
    console.error(
      JSON.stringify({
        event:
          count === undefined
            ? 'device_session_realtime_close_failed'
            : 'device_session_realtime_close_batch_unconfirmed',
        target,
        reason,
        ...(status === undefined ? {} : { status }),
        ...(count === undefined ? {} : { count }),
      })
    );
    return {
      outcome: kind === 'terminal' ? { kind: 'terminal', reason } : { kind: 'retryable', reason },
      unconfirmed: count ?? 1,
    };
  }
  if (sender.kind !== 'sts') {
    // Sender resolution failures (misconfigured receiver URL, STS scope or
    // environment gates) are operator-fixable, so they retry within the
    // outbox attempt cap instead of failing the close permanently.
    const rawReason = sender.kind === 'refused' ? sender.reason : 'credential_refused';
    const reason: RealtimeCloseReason =
      rawReason === 'sts_production_only' ? 'sts_production_only' : 'credential_refused';
    if (count !== undefined) return failure(reason, 'retryable');
    console.warn(
      JSON.stringify({ event: 'device_session_realtime_close_skipped', target, reason: rawReason })
    );
    return { outcome: { kind: 'retryable', reason }, unconfirmed: 1 };
  }

  let phase: 'credential' | 'request' | 'response' = 'credential';
  try {
    const credential = await untilAborted(
      serviceSenderHeaders({
        sender,
        variable: 'device_session_realtime_close',
        label: 'device session realtime close',
        request,
        legacyHeaders: async () => {
          throw new ServiceSenderCredentialError({ kind: 'refused', reason: 'sts_required' });
        },
      }),
      signal
    );
    phase = 'request';
    const response = await fetchWithinBudget(`${receiver}${DEVICE_CLOSE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...credential },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok || count === undefined) {
      await untilAborted(response.body?.cancel() ?? Promise.resolve(), signal).catch(() => {});
      if (response.ok) return { outcome: { kind: 'confirmed' }, unconfirmed: 0 };
      // 401/403/404 are receiver auth/config faults an operator can fix
      // (rotation, scope grant, deploy), so they retry; terminal is reserved
      // for unretryable client payload errors such as 400.
      const retryable =
        response.status >= 500 ||
        response.status === 401 ||
        response.status === 403 ||
        response.status === 404 ||
        response.status === 408 ||
        response.status === 429;
      return failure('http_status', retryable ? 'retryable' : 'terminal', response.status);
    }
    phase = 'response';
    const parsed = deviceCloseBatchResult.safeParse(await untilAborted(response.json(), signal));
    if (!parsed.success) return failure('invalid_response', 'retryable', response.status);
    const { confirmed, failed, timedOut, unattempted } = parsed.data;
    if (confirmed + failed + timedOut + unattempted !== count)
      return failure('invalid_response', 'retryable', response.status);
    const unconfirmed = count - confirmed;
    return {
      outcome:
        unconfirmed === 0
          ? { kind: 'confirmed' }
          : { kind: 'retryable', reason: 'partial_unconfirmed' },
      unconfirmed,
    };
  } catch (error) {
    const reason: RealtimeCloseReason =
      signal.aborted || error instanceof ServiceFetchTimeoutError
        ? 'timeout'
        : error instanceof ServiceSenderCredentialError && error.failure.kind === 'refused'
          ? 'credential_refused'
          : phase === 'credential'
            ? 'credential_unavailable'
            : phase === 'response'
              ? 'invalid_response'
              : 'network';
    // Credential refusals and malformed responses are fixable receiver or
    // configuration faults; every caught send failure retries within the cap.
    return failure(reason, 'retryable');
  }
}

export type ClaimedCloseDispatchOutcome = 'delivered' | 'retried' | 'failed';

/**
 * Sends one claimed outbox row and drives its mark, fenced on `claimed_at`.
 * A null mark means the claim was reclaimed and re-claimed mid-flight; the
 * newer claim owns the row, so the dispatched count still reflects the send.
 */
export async function dispatchClaimedDeviceSessionRealtimeClose(
  row: DeviceSessionRealtimeCloseRow
): Promise<ClaimedCloseDispatchOutcome> {
  const claimedAt = row.claimed_at;
  if (!claimedAt) {
    // Unreachable through the claim, which always stamps the claim.
    return 'failed';
  }
  if (!isReceiver(row.receiver)) {
    await markDeviceSessionRealtimeCloseFailed(db, {
      id: row.id,
      claimedAt,
      reason: 'invalid_receiver',
    });
    console.error(
      JSON.stringify({
        event: 'device_session_realtime_close_failed',
        target: 'unknown',
        reason: 'invalid_receiver',
      })
    );
    return 'failed';
  }
  const receiver = row.receiver;
  const body = deviceCloseSingleBody(receiver, {
    kiloUserId: row.kilo_user_id,
    deviceSessionId: row.device_session_id ?? undefined,
  });
  const { outcome } = await sendClose(
    receiver,
    body,
    AbortSignal.timeout(WEB_CLOSE_REQUEST_BUDGET_MS)
  );
  if (outcome.kind === 'confirmed') {
    await markDeviceSessionRealtimeCloseDelivered(db, { id: row.id, claimedAt });
    return 'delivered';
  }
  if (outcome.kind === 'terminal') {
    await markDeviceSessionRealtimeCloseFailed(db, {
      id: row.id,
      claimedAt,
      reason: outcome.reason,
    });
    return 'failed';
  }
  const marked = await markDeviceSessionRealtimeCloseRetryOrFailed(db, {
    id: row.id,
    claimedAt,
    reason: outcome.reason,
  });
  return marked?.outcome === 'failed' ? 'failed' : 'retried';
}

/** Rows dispatched concurrently by one drain pass. */
export const CLAIMED_CLOSE_DISPATCH_CONCURRENCY = 8;

/**
 * Dispatches claimed rows with bounded concurrency until `deadlineAt`. Each
 * row is isolated: a mark that throws (for example a transient deadlock) is
 * logged with a fixed reason, counted failed for this pass, and never aborts
 * the remaining rows — its claim stays `sending` for the stale reclaim.
 * Rows not started before the deadline are left for reclaim and the next pass.
 */
export async function dispatchClaimedDeviceSessionRealtimeCloses(
  rows: readonly DeviceSessionRealtimeCloseRow[],
  deadlineAt: number
): Promise<Record<ClaimedCloseDispatchOutcome, number>> {
  const counts: Record<ClaimedCloseDispatchOutcome, number> = {
    delivered: 0,
    retried: 0,
    failed: 0,
  };
  for (let offset = 0; offset < rows.length; offset += CLAIMED_CLOSE_DISPATCH_CONCURRENCY) {
    if (Date.now() >= deadlineAt) break;
    await Promise.all(
      rows.slice(offset, offset + CLAIMED_CLOSE_DISPATCH_CONCURRENCY).map(async row => {
        try {
          counts[await dispatchClaimedDeviceSessionRealtimeClose(row)] += 1;
        } catch {
          counts.failed += 1;
          console.error(
            JSON.stringify({
              event: 'device_session_realtime_close_failed',
              target: row.receiver,
              reason: 'dispatch_failed',
            })
          );
        }
      })
    );
  }
  return counts;
}

export async function closeDeviceSessionRealtimeConnections(
  { kiloUserId, deviceSessionId }: Revocation,
  options?: { persist?: boolean }
): Promise<UnconfirmedDeviceClosures> {
  const [sessionIngest, eventService] = await Promise.all([
    sendClose(
      'session-ingest',
      deviceCloseSingleBody('session-ingest', { kiloUserId, deviceSessionId }),
      AbortSignal.timeout(WEB_CLOSE_REQUEST_BUDGET_MS)
    ),
    sendClose(
      'event-service',
      deviceCloseSingleBody('event-service', { kiloUserId, deviceSessionId }),
      AbortSignal.timeout(WEB_CLOSE_REQUEST_BUDGET_MS)
    ),
  ]);
  const result: UnconfirmedDeviceClosures = {
    'session-ingest': sessionIngest.unconfirmed,
    'event-service': eventService.unconfirmed,
  };
  const unconfirmedInputs: DeviceSessionRealtimeCloseEnqueueInput[] = [];
  if (sessionIngest.unconfirmed > 0) {
    unconfirmedInputs.push({
      kiloUserId,
      deviceSessionId: deviceSessionId ?? null,
      receiver: 'session-ingest',
    });
  }
  if (eventService.unconfirmed > 0) {
    unconfirmedInputs.push({
      kiloUserId,
      deviceSessionId: deviceSessionId ?? null,
      receiver: 'event-service',
    });
  }
  if (options?.persist !== false) {
    await enqueueClosesBestEffort(unconfirmedInputs);
  }
  return result;
}

export async function closeBlockedAccounts(
  userIds: string[],
  deadlineAt = Date.now() + BULK_DEVICE_CLOSE_BUDGET_MS
): Promise<UnconfirmedDeviceClosures> {
  const result = emptyUnconfirmedDeviceClosures();
  const deadline = Math.min(deadlineAt, Date.now() + BULK_DEVICE_CLOSE_BUDGET_MS);
  // Batch replies carry counts only, never which users stayed open, so any
  // chunk with an unconfirmed close enqueues a user-wide close for every
  // user in that chunk. A redundant close is idempotent at the receivers.
  const unconfirmedInputs: DeviceSessionRealtimeCloseEnqueueInput[] = [];
  let offset = 0;
  const drain = async () => {
    while (offset < userIds.length && Date.now() < deadline) {
      const chunk = userIds.slice(offset, offset + DEVICE_CLOSE_BATCH_LIMIT);
      offset += chunk.length;
      const signal = AbortSignal.timeout(
        Math.max(0, Math.min(WEB_CLOSE_REQUEST_BUDGET_MS, deadline - Date.now()))
      );
      await Promise.all(
        receivers.map(async receiver => {
          const { unconfirmed } = await sendClose(
            receiver,
            { userIds: chunk },
            signal,
            chunk.length
          );
          result[receiver] += unconfirmed;
          if (unconfirmed > 0) {
            for (const kiloUserId of chunk) {
              unconfirmedInputs.push({ kiloUserId, deviceSessionId: null, receiver });
            }
          }
        })
      );
    }
  };
  await Promise.all(Array.from({ length: WEB_CLOSE_BATCH_CONCURRENCY }, drain));
  const unattempted = userIds.length - offset;
  if (unattempted > 0) {
    for (const target of receivers) {
      result[target] += unattempted;
      console.error(
        JSON.stringify({
          event: 'device_session_realtime_close_batch_unconfirmed',
          target,
          reason: 'unattempted',
          count: unattempted,
        })
      );
      for (const kiloUserId of userIds.slice(offset)) {
        unconfirmedInputs.push({ kiloUserId, deviceSessionId: null, receiver: target });
      }
    }
  }
  await enqueueClosesBestEffort(unconfirmedInputs);
  return result;
}

/** Wall-clock budget for the after-response dispatch attempt. */
const AFTER_RESPONSE_DISPATCH_BUDGET_MS = 20_000;
/** Rows claimed per sub-batch, so a pass that hits its budget strands few rows. */
const CLAIM_SUB_BATCH_SIZE = 25;

export type ClaimedCloseDrainSummary = Record<ClaimedCloseDispatchOutcome, number> & {
  claimed: number;
};

/**
 * Claims due outbox rows in bounded sub-batches and dispatches each sub-batch
 * until the limit or deadline is reached. No claim happens once the deadline
 * has passed, so rows are never stranded in `sending` by a zero budget.
 */
export async function claimAndDispatchDeviceSessionRealtimeCloses(
  limit: number,
  deadlineAt: number
): Promise<ClaimedCloseDrainSummary> {
  const summary: ClaimedCloseDrainSummary = {
    claimed: 0,
    delivered: 0,
    retried: 0,
    failed: 0,
  };
  let remaining = limit;
  while (remaining > 0 && Date.now() < deadlineAt) {
    const claimed = await claimDueDeviceSessionRealtimeCloses(
      db,
      Math.min(CLAIM_SUB_BATCH_SIZE, remaining)
    );
    if (claimed.length === 0) break;
    remaining -= claimed.length;
    summary.claimed += claimed.length;
    const batchCounts = await dispatchClaimedDeviceSessionRealtimeCloses(claimed, deadlineAt);
    summary.delivered += batchCounts.delivered;
    summary.retried += batchCounts.retried;
    summary.failed += batchCounts.failed;
  }
  return summary;
}

/**
 * Runs after a revocation commits: closes the revoked sessions' sockets, and
 * drops their cached answers on this instance. A caller that revokes inside its
 * own transaction has no other point after the commit to drop them.
 */
export async function scheduleDeviceSessionRealtimeClose(
  params: Revocation | Revocation[],
  options?: { persist?: boolean }
): Promise<void> {
  const requests = Array.isArray(params) ? params : [params];
  if (requests.length === 0) return;
  for (const { kiloUserId, deviceSessionId } of requests) {
    if (deviceSessionId === undefined) invalidateDeviceSessionsForUser(kiloUserId);
    else invalidateDeviceSession(deviceSessionId);
  }
  const onSchedulingFailure = () => {
    console.error(
      JSON.stringify({
        event: 'device_session_realtime_close_failed',
        target: 'both',
        reason: 'scheduling',
      })
    );
  };
  const runDirectFallback = async () => {
    await runAfterResponse(async () => {
      const deadlineAt = Date.now() + AFTER_RESPONSE_DISPATCH_BUDGET_MS;
      for (let offset = 0; offset < requests.length; offset += CLAIMED_CLOSE_DISPATCH_CONCURRENCY) {
        if (Date.now() >= deadlineAt) {
          console.error(
            JSON.stringify({
              event: 'device_session_realtime_close_fallback_budget_exceeded',
              dropped: requests.length - offset,
              total: requests.length,
            })
          );
          break;
        }
        await Promise.all(
          requests
            .slice(offset, offset + CLAIMED_CLOSE_DISPATCH_CONCURRENCY)
            .map(request => closeDeviceSessionRealtimeConnections(request, options))
        );
      }
    }, onSchedulingFailure);
  };
  // Account erasure calls this post-commit after deleting all outbox rows for
  // the user; persisting new rows would re-store the erased user id.
  if (options?.persist === false) {
    await runDirectFallback();
    return;
  }
  // Enqueue first so the close is durable even when the after-response
  // attempt never runs; the immediate attempt below then claims and sends
  // due rows (its own included) and marks them delivered/retry.
  const enqueued = await enqueueClosesBestEffort(
    requests.flatMap(({ kiloUserId, deviceSessionId }) =>
      receivers.map(receiver => ({
        kiloUserId,
        deviceSessionId: deviceSessionId ?? null,
        receiver,
      }))
    )
  );
  if (enqueued === null) {
    // The durable insert failed (a DB blip or a not-yet-applied migration),
    // so no outbox row will ever deliver this close. Fall back to the direct
    // HTTP attempt, which does not depend on the DB, rather than silently
    // dropping a security-relevant socket close.
    await runDirectFallback();
    return;
  }
  await runAfterResponse(async () => {
    const deadlineAt = Date.now() + AFTER_RESPONSE_DISPATCH_BUDGET_MS;
    await claimAndDispatchDeviceSessionRealtimeCloses(
      Math.min(200, Math.max(2, requests.length * receivers.length)),
      deadlineAt
    );
  }, onSchedulingFailure);
}
