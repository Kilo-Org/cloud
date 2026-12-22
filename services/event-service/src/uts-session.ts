import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { closeWebSocketQuietly as closeSocketQuietly } from '@kilocode/worker-utils/websocket-close';
import {
  checkUtsSocketRecordRevocation,
  createUtsUserGate,
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  stsFeedAuthFromEnv,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromLiveness,
  utsSocketRecordSchema,
  utsSocketUncheckedGap,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/worker-uts-auth';
import { z } from 'zod';

export {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromLiveness,
  utsSocketRecordSchema,
  utsSocketUncheckedGap,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  type UtsSocketGateResult,
  type UtsSocketHeaderState,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
  type UtsSocketSessionRecord,
} from '@kilocode/worker-uts-auth';

export { utsSocketHeaderState };

/** A UTS access token's verified session metadata, with its required token expiry. */
export type UtsSession = UtsSocketRecord & { expiresAt: number };

/**
 * The UTS contract of `POST /connect-ticket` and the revocation rechecks of its sockets: the
 * ticket opens the caller's own event stream, so a token bound to an organization or acting for
 * someone else is refused.
 */
export const eventServiceUserGate = createUtsUserGate({
  audience: EVENT_SERVICE_AUDIENCE,
  routes: {
    connectTicket: {
      scope: 'event-service:events.subscribe',
      requiresSession: true,
      org: 'forbidden',
    },
  },
});

export type EventServiceFeedEnv = StsFeedEnv & {
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
};

export function eventServiceFeedEnv(env: EventServiceFeedEnv): UserBearerEnv {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
  };
}

export const utsSessionSchema = utsSocketRecordSchema.extend({
  expiresAt: z.number().int().positive(),
});

/**
 * The strict UTS socket record a forwarded upgrade carries, or null for legacy or malformed
 * headers. Unlike the shared permissive reader, an expiry header is required.
 */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const state = utsSocketHeaderState(headers);
  return state.kind === 'valid' ? state.record : null;
}

/**
 * Rechecks one record against the UTS revocation feed. The default refresh read is deliberate:
 * a socket's periodic recheck must observe revocations issued since the last feed copy.
 */
export async function checkUtsSocketRevocation(
  env: EventServiceFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  return checkUtsSocketRecordRevocation(
    eventServiceUserGate,
    eventServiceFeedEnv(env),
    waitUntil,
    record,
    feed
  );
}

export function checkUtsSessionRevocation(
  env: EventServiceFeedEnv,
  record: UtsSocketRecord,
  waitUntil: (promise: Promise<unknown>) => void,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  return checkUtsSocketRevocation(env, waitUntil, record, feed);
}

/** Reads the liveness fields out of an existing socket attachment, preserving unknown fields. */
export function readUtsSocketLiveness(value: unknown): UtsSocketLivenessState {
  if (typeof value !== 'object' || value === null || !('utsSid' in value)) return {};
  const parsed = utsSocketLivenessSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const sid = (value as { utsSid?: unknown }).utsSid;
  return { utsSid: typeof sid === 'string' ? sid : 'invalid' };
}

export function nextUtsSocketAlarm(states: Iterable<UtsSocketLivenessState>): number | null {
  let at = Infinity;
  for (const state of states) {
    const socketAt = nextUtsLivenessAlarm(state);
    if (socketAt !== null) at = Math.min(at, socketAt);
  }
  return Number.isFinite(at) ? at : null;
}

function checkUtsSocketAttachment(
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker
): Promise<UtsSocketRevocationOutcome> {
  const record = utsSocketRecordFromLiveness(state);
  if (record === null) return Promise.resolve('unavailable');
  return check(record);
}

const socketRechecks = new WeakMap<WebSocket, Promise<boolean>>();

export type RevalidateUtsSocketOptions = {
  force?: boolean;
  persist?: (patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'>) => void;
};

export async function revalidateUtsSocket(
  socket: WebSocket,
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker,
  close: (code: number, reason: string) => void = (code, reason) =>
    closeSocketQuietly(socket, code, reason),
  options: RevalidateUtsSocketOptions = {}
): Promise<boolean> {
  if (state.utsSid === undefined) return true;
  const now = Date.now();
  if (utsSocketAuthorizationExpired(state, now)) {
    close(1008, 'Session expired');
    return false;
  }
  if (utsSocketUncheckedGap(state, now)) {
    close(UTS_SOCKET_RETRY_CLOSE_CODE, 'Session revalidation required');
    return false;
  }
  const force = options.force === true;
  if (!force && !utsSocketRecheckDue(state, now)) return true;
  const existing = socketRechecks.get(socket);
  if (existing !== undefined) return existing;
  const pending = gateUtsSocketFrame(
    state,
    () => checkUtsSocketAttachment(state, check),
    now,
    force
  )
    .then(result => {
      if (result.action === 'close') {
        close(result.closeCode, result.reason);
        return false;
      }
      if (socket.readyState !== WebSocket.OPEN) return false;
      const checkedAt = result.patch.utsRevocationCheckedAt;
      if (checkedAt === undefined) return true;
      if (options.persist !== undefined) {
        options.persist({ utsRevocationCheckedAt: checkedAt });
        return true;
      }
      const attachment: unknown = socket.deserializeAttachment();
      if (typeof attachment === 'object' && attachment !== null) {
        socket.serializeAttachment({ ...attachment, utsRevocationCheckedAt: checkedAt });
      }
      return true;
    })
    .finally(() => socketRechecks.delete(socket));
  socketRechecks.set(socket, pending);
  return pending;
}
