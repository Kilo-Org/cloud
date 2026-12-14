import 'server-only';

import {
  EVENT_SERVICE_PRODUCTION_ORIGIN,
  SESSION_INGEST_PRODUCTION_ORIGIN,
  STS_EVENT_SERVICE_DEVICE_SESSIONS_CLOSE,
  STS_SESSION_INGEST_DEVICE_SESSIONS_CLOSE,
} from '@kilocode/sts-contracts';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { SESSION_INGEST_WORKER_URL } from '@kilocode/web-shared/lib/config.server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  resolveServiceSenderAuth,
  ServiceSenderCredentialError,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
import {
  claimDueDeviceSessionRealtimeCloses,
  enqueueDeviceSessionRealtimeCloses,
  markDeviceSessionRealtimeCloseDelivered,
  markDeviceSessionRealtimeCloseFailed,
  markDeviceSessionRealtimeCloseRetryOrFailed,
  type DeviceSessionRealtimeCloseEnqueueInput,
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
  deviceCloseBatchResult,
} from '@kilocode/worker-utils/device-session-close';
import { runAfterResponse } from '@/lib/after-response';

type Revocation = { kiloUserId: string; deviceSessionId?: string };

const CLOSE_PATH = '/internal/device-session/revoke';

function httpBaseUrl(value: string): string {
  return value.replace(/^ws(s?):/, 'http$1:').replace(/\/$/, '');
}

const targets = {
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
type Receiver = keyof typeof targets;
const receivers: Receiver[] = ['session-ingest', 'event-service'];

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
  return { 'session-ingest': 0, 'event-service': 0 };
}

export function accumulateUnconfirmedDeviceClosures(
  total: UnconfirmedDeviceClosures,
  batch: UnconfirmedDeviceClosures
): void {
  for (const receiver of receivers) total[receiver] += batch[receiver];
}

/**
 * Enqueues unconfirmed closes into the durable outbox, best-effort: a failed
 * enqueue logs a fixed reason and returns 0 instead of throwing into the
 * revocation path, whose return counts must survive. The cron drainer is
 * not the only safety net — the immediate-send counts stay authoritative.
 * Returns the number of newly inserted rows.
 */
async function enqueueClosesBestEffort(
  inputs: readonly DeviceSessionRealtimeCloseEnqueueInput[]
): Promise<number> {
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
    return 0;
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
    const rawReason = sender.kind === 'refused' ? sender.reason : 'credential_refused';
    const reason: RealtimeCloseReason =
      rawReason === 'sts_production_only' ? 'sts_production_only' : 'credential_refused';
    if (count !== undefined) return failure(reason, 'terminal');
    console.warn(
      JSON.stringify({ event: 'device_session_realtime_close_skipped', target, reason: rawReason })
    );
    return { outcome: { kind: 'terminal', reason }, unconfirmed: 1 };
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
    const response = await fetchWithinBudget(`${receiver}${CLOSE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...credential },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    });
    if (!response.ok || count === undefined) {
      await untilAborted(response.body?.cancel() ?? Promise.resolve(), signal).catch(() => {});
      if (response.ok) return { outcome: { kind: 'confirmed' }, unconfirmed: 0 };
      const retryable =
        response.status >= 500 || response.status === 408 || response.status === 429;
      return failure('http_status', retryable ? 'retryable' : 'terminal', response.status);
    }
    phase = 'response';
    const parsed = deviceCloseBatchResult.safeParse(await untilAborted(response.json(), signal));
    if (!parsed.success) return failure('invalid_response', 'terminal', response.status);
    const { confirmed, failed, timedOut, unattempted } = parsed.data;
    if (confirmed + failed + timedOut + unattempted !== count)
      return failure('invalid_response', 'terminal', response.status);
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
    const kind =
      reason === 'credential_refused' || reason === 'invalid_response' ? 'terminal' : 'retryable';
    return failure(reason, kind);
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
  const receiver: Receiver = row.receiver === 'event-service' ? 'event-service' : 'session-ingest';
  const body =
    receiver === 'event-service'
      ? { userId: row.kilo_user_id, deviceSessionId: row.device_session_id ?? undefined }
      : { kiloUserId: row.kilo_user_id, deviceSessionId: row.device_session_id ?? undefined };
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

export async function closeDeviceSessionRealtimeConnections({
  kiloUserId,
  deviceSessionId,
}: Revocation): Promise<UnconfirmedDeviceClosures> {
  const [sessionIngest, eventService] = await Promise.all([
    sendClose(
      'session-ingest',
      { kiloUserId, deviceSessionId },
      AbortSignal.timeout(WEB_CLOSE_REQUEST_BUDGET_MS)
    ),
    sendClose(
      'event-service',
      { userId: kiloUserId, deviceSessionId },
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
  await enqueueClosesBestEffort(unconfirmedInputs);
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

export async function scheduleDeviceSessionRealtimeClose(
  params: Revocation | Revocation[]
): Promise<void> {
  const requests = Array.isArray(params) ? params : [params];
  if (requests.length === 0) return;
  // Enqueue first so the close is durable even when the after-response
  // attempt never runs; the immediate attempt below then claims and sends
  // due rows (its own included) and marks them delivered/retry.
  await enqueueClosesBestEffort(
    requests.flatMap(({ kiloUserId, deviceSessionId }) =>
      receivers.map(receiver => ({
        kiloUserId,
        deviceSessionId: deviceSessionId ?? null,
        receiver,
      }))
    )
  );
  await runAfterResponse(
    async () => {
      const limit = Math.min(200, Math.max(2, requests.length * receivers.length));
      const claimed = await claimDueDeviceSessionRealtimeCloses(db, limit);
      for (const row of claimed) {
        await dispatchClaimedDeviceSessionRealtimeClose(row);
      }
    },
    () => {
      console.error(
        JSON.stringify({
          event: 'device_session_realtime_close_failed',
          target: 'both',
          reason: 'scheduling',
        })
      );
    }
  );
}
