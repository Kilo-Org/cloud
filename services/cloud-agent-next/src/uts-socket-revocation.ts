import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import {
  nextUtsSocketAlarm as nextUtsSocketAlarmForStates,
  parseUtsSocketHeaders,
  parseUtsSocketLiveness,
  revalidateUtsSocket as revalidateUtsSocketShared,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  type RevalidateUtsSocketOptions,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/worker-uts-auth';
import { cloudAgentFeedEnv, type CloudAgentFeedEnv } from './uts/feed-auth.js';
import { closeWebSocketQuietly } from './shared/websocket-close.js';

export {
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type RevalidateUtsSocketOptions,
  type UtsSocketGateResult,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/worker-uts-auth';

/** The UTS socket record a forwarded upgrade carries, with its optional grant expiry. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const state = parseUtsSocketHeaders(headers);
  return state.kind === 'valid' ? state.record : null;
}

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
  const { sub, sid, issuedAt, kid } = record;
  const config = cloudAgentFeedEnv(env);
  const result =
    kid === undefined
      ? await gate.checkSession({ sub, sid, issuedAt }, config, { waitUntil })
      : await gate.checkTokenRecord({ sub, sid, issuedAt, kid }, config, waitUntil);
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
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
  const state = parseUtsSocketLiveness(socket.deserializeAttachment());
  if (isOpen) socketLivenessCache.set(socket, { state, cachedAt: now });
  return state;
}

export function nextUtsSocketAlarm(sockets: Iterable<WebSocket>): number | null {
  const states: UtsSocketLivenessState[] = [];
  for (const socket of sockets) {
    if (socket.readyState !== WebSocket.OPEN) continue;
    const state = readUtsSocketLiveness(socket);
    if (state !== undefined) states.push(state);
  }
  return nextUtsSocketAlarmForStates(states);
}

export function revalidateUtsSocket(
  socket: WebSocket,
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker,
  close: (code: number, reason: string) => void = (code, reason) =>
    closeWebSocketQuietly(socket, code, reason),
  options: RevalidateUtsSocketOptions = {}
): Promise<boolean> {
  return revalidateUtsSocketShared(socket, state, check, close, {
    ...options,
    invalidate: target => {
      invalidateUtsSocketLiveness(target);
      options.invalidate?.(target);
    },
  });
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
