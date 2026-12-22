import { createUtsUserGate, checkUtsSocketRecordRevocation } from '@kilocode/worker-uts-auth';
import {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  utsSocketAuthorizationExpired,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromLiveness,
  utsSocketUncheckedGap,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/uts-contracts';
import { cloudAgentFeedEnv, type CloudAgentFeedEnv } from './uts/feed-auth.js';
import { closeWebSocketQuietly } from './shared/websocket-close.js';

export {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketRecordFromHeaders,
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
} from '@kilocode/uts-contracts';

// `checkSession` reads only the feed configuration; the route table exists
// for the gate's shape and is never decided on here.
const gate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    read: { scope: 'cloud-agent-next:sessions.read', requiresSession: true, org: 'forbidden' },
  },
});

/** Rechecks one record against the UTS revocation feed. */
export async function checkUtsSocketRevocation(
  env: CloudAgentFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord
): Promise<UtsSocketRevocationOutcome> {
  return checkUtsSocketRecordRevocation(gate, cloudAgentFeedEnv(env), waitUntil, record);
}

function checkUtsSocketAttachment(
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker
): Promise<UtsSocketRevocationOutcome> {
  const record = utsSocketRecordFromLiveness(state);
  if (record === null) return Promise.resolve('unavailable');
  return check(record);
}

type CachedUtsSocketLiveness = {
  state: UtsSocketLivenessState | undefined;
  cachedAt: number;
};

const socketLivenessCache = new WeakMap<WebSocket, CachedUtsSocketLiveness>();

/** Drops a socket's cached liveness so the next read deserializes its attachment again. */
export function invalidateUtsSocketLiveness(socket: WebSocket): void {
  socketLivenessCache.delete(socket);
}

export function readUtsSocketLiveness(socket: WebSocket): UtsSocketLivenessState | undefined {
  const now = Date.now();
  const isOpen = socket.readyState === WebSocket.OPEN;
  if (!isOpen) {
    socketLivenessCache.delete(socket);
  } else {
    const cached = socketLivenessCache.get(socket);
    if (cached !== undefined) {
      const age = now - cached.cachedAt;
      if (age >= 0 && age < UTS_SOCKET_RECHECK_INTERVAL_MS) return cached.state;
      socketLivenessCache.delete(socket);
    }
  }
  const value: unknown = socket.deserializeAttachment();
  const state =
    typeof value === 'object' && value !== null && 'utsSid' in value
      ? utsSocketLivenessSchema.safeParse(value).data
      : undefined;
  if (isOpen) socketLivenessCache.set(socket, { state, cachedAt: now });
  return state;
}

export function nextUtsSocketAlarm(sockets: Iterable<WebSocket>): number | null {
  let at = Infinity;
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    const state = readUtsSocketLiveness(socket);
    if (state === undefined) continue;
    const socketAt = nextUtsLivenessAlarm(state);
    if (socketAt !== null) at = Math.min(at, socketAt);
  }
  return Number.isFinite(at) ? at : null;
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
    closeWebSocketQuietly(socket, code, reason),
  options: RevalidateUtsSocketOptions = {}
): Promise<boolean> {
  if (state.utsSid === undefined) return true;
  const now = Date.now();
  if (utsSocketAuthorizationExpired(state, now)) {
    invalidateUtsSocketLiveness(socket);
    close(1008, 'Session expired');
    return false;
  }
  if (utsSocketUncheckedGap(state, now)) {
    invalidateUtsSocketLiveness(socket);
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
        invalidateUtsSocketLiveness(socket);
        close(result.closeCode, result.reason);
        return false;
      }
      if (socket.readyState !== WebSocket.OPEN) {
        invalidateUtsSocketLiveness(socket);
        return false;
      }
      const checkedAt = result.patch.utsRevocationCheckedAt;
      if (checkedAt === undefined) {
        invalidateUtsSocketLiveness(socket);
        return true;
      }
      if (options.persist !== undefined) {
        options.persist({ utsRevocationCheckedAt: checkedAt });
        invalidateUtsSocketLiveness(socket);
        return true;
      }
      const attachment: unknown = socket.deserializeAttachment();
      if (typeof attachment === 'object' && attachment !== null) {
        socket.serializeAttachment({ ...attachment, ...result.patch });
        invalidateUtsSocketLiveness(socket);
      }
      return true;
    })
    .finally(() => socketRechecks.delete(socket));
  socketRechecks.set(socket, pending);
  return pending;
}

export async function recheckUtsSockets(
  sockets: readonly WebSocket[],
  check: UtsSocketRevocationChecker
): Promise<void> {
  await Promise.all(
    sockets.map(async socket => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const state = readUtsSocketLiveness(socket);
      if (state?.utsSid !== undefined) await revalidateUtsSocket(socket, state, check);
    })
  );
}
