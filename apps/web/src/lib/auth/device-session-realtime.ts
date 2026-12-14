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
  resolveServiceSenderAuth,
  ServiceSenderCredentialError,
  serviceSenderHeaders,
} from '@kilocode/web-shared/lib/service-sender-auth';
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

async function sendClose(
  target: Receiver,
  body: object,
  signal: AbortSignal,
  count?: number
): Promise<number> {
  const { request, productionOrigin, url } = targets[target];
  const receiver = httpBaseUrl(url() ?? '');
  const sender = resolveServiceSenderAuth({
    auth: 'sts',
    url: receiver,
    productionOrigin,
    runtime: process.env,
  });
  function failure(reason: string, status?: number): number {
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
    return count ?? 1;
  }
  if (sender.kind !== 'sts') {
    const reason = sender.kind === 'refused' ? sender.reason : 'credential_refused';
    if (count !== undefined) return failure(reason);
    console.warn(
      JSON.stringify({ event: 'device_session_realtime_close_skipped', target, reason })
    );
    return 1;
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
      return response.ok ? 0 : failure('http_status', response.status);
    }
    phase = 'response';
    const parsed = deviceCloseBatchResult.safeParse(await untilAborted(response.json(), signal));
    if (!parsed.success) return failure('invalid_response', response.status);
    const { confirmed, failed, timedOut, unattempted } = parsed.data;
    if (confirmed + failed + timedOut + unattempted !== count)
      return failure('invalid_response', response.status);
    return count - confirmed;
  } catch (error) {
    const reason =
      signal.aborted || error instanceof ServiceFetchTimeoutError
        ? 'timeout'
        : error instanceof ServiceSenderCredentialError && error.failure.kind === 'refused'
          ? 'credential_refused'
          : phase === 'credential'
            ? 'credential_unavailable'
            : phase === 'response'
              ? 'invalid_response'
              : 'network';
    return failure(reason);
  }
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
  return { 'session-ingest': sessionIngest, 'event-service': eventService };
}

export async function closeBlockedAccounts(
  userIds: string[],
  deadlineAt = Date.now() + BULK_DEVICE_CLOSE_BUDGET_MS
): Promise<UnconfirmedDeviceClosures> {
  const result = emptyUnconfirmedDeviceClosures();
  const deadline = Math.min(deadlineAt, Date.now() + BULK_DEVICE_CLOSE_BUDGET_MS);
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
          const unconfirmed = await sendClose(receiver, { userIds: chunk }, signal, chunk.length);
          result[receiver] += unconfirmed;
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
    }
  }
  return result;
}

export async function scheduleDeviceSessionRealtimeClose(
  params: Revocation | Revocation[]
): Promise<void> {
  const requests = Array.isArray(params) ? params : [params];
  if (requests.length === 0) return;
  await runAfterResponse(
    async () => {
      const batchSize = 16;
      for (let offset = 0; offset < requests.length; offset += batchSize) {
        await Promise.all(
          requests.slice(offset, offset + batchSize).map(closeDeviceSessionRealtimeConnections)
        );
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
