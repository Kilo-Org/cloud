import {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  nextUtsSocketAlarm as nextLivenessAlarm,
  readUtsSocketLiveness as readAttachmentUtsSocketLiveness,
  utsSocketAuthorizationExpired,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
} from '@kilocode/uts-contracts';
import type {
  BrowserSessionCheckContext,
  BrowserSessionRecord,
  RecordCheckResult,
  UtsTokenRecord,
  WaitUntil,
} from '@kilocode/verify';
import type { UserBearerEnv } from './shared';

export {
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_ORG_HEADER,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  setUtsSocketHeaders,
  utsSessionSchema,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecordFromHeaders,
  utsSocketRecordSchema,
  type UtsSession,
  type UtsSocketGateResult,
  type UtsSocketHeaderState,
} from '@kilocode/uts-contracts';
export {
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  utsSocketAuthorizationExpired,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationChecker,
  type UtsSocketRevocationOutcome,
};

export {
  readAttachmentUtsSocketLiveness as readUtsSocketAttachmentLiveness,
  nextLivenessAlarm as nextUtsSocketLivenessAlarm,
};

export type UtsSocketRevocationGate = {
  checkTokenRecord(
    record: UtsTokenRecord,
    env: UserBearerEnv,
    waitUntil: WaitUntil,
    feed?: BrowserSessionCheckContext['feed']
  ): Promise<RecordCheckResult>;
  checkSession(
    record: BrowserSessionRecord,
    env: UserBearerEnv,
    ctx: BrowserSessionCheckContext
  ): Promise<RecordCheckResult>;
};

/**
 * Rechecks one record against the UTS revocation feed. The default refresh read is deliberate:
 * a socket's periodic recheck must observe revocations issued since the last feed copy.
 */
export async function checkUtsSocketRevocation(
  gate: UtsSocketRevocationGate,
  env: UserBearerEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  const { sub, sid, issuedAt, kid, org } = record;
  const orgField = org === undefined ? {} : { org };
  const result =
    kid === undefined
      ? await gate.checkSession({ sub, sid, issuedAt, ...orgField }, env, { waitUntil, feed })
      : await gate.checkTokenRecord({ sub, sid, issuedAt, kid, ...orgField }, env, waitUntil, feed);
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}

export type UtsSocket = {
  readyState: number;
  close(code?: number, reason?: string): void;
  deserializeAttachment(): unknown;
  serializeAttachment(value: unknown): void;
};

type CachedUtsSocketLiveness = {
  state: UtsSocketLivenessState | undefined;
  cachedAt: number;
};

const socketLivenessCache = new WeakMap<UtsSocket, CachedUtsSocketLiveness>();

/** Drops a socket's cached liveness so the next read deserializes its attachment again. */
export function invalidateUtsSocketLiveness(socket: UtsSocket): void {
  socketLivenessCache.delete(socket);
}

/**
 * Reads and caches the persisted liveness of a UTS socket. A legacy attachment without UTS fields
 * yields undefined; an attachment that names a UTS session but fails validation yields the
 * fail-closed liveness state, so callers never treat it as legacy.
 */
export function readUtsSocketLiveness(socket: UtsSocket): UtsSocketLivenessState | undefined {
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
      ? readAttachmentUtsSocketLiveness(value)
      : undefined;
  if (isOpen) socketLivenessCache.set(socket, { state, cachedAt: now });
  return state;
}

export function nextUtsSocketAlarm(sockets: Iterable<UtsSocket>): number | null {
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

function checkUtsSocketAttachment(
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker
): Promise<UtsSocketRevocationOutcome> {
  const { utsSub: sub, utsSid: sid, utsIssuedAt: issuedAt, utsKid: kid, utsOrg: org } = state;
  if (sub === undefined || sid === undefined || issuedAt === undefined) {
    return Promise.resolve('unavailable');
  }
  return check({
    sub,
    sid,
    issuedAt,
    ...(state.utsExpiresAt !== undefined ? { expiresAt: state.utsExpiresAt } : {}),
    ...(kid !== undefined ? { kid } : {}),
    ...(org !== undefined ? { org } : {}),
  });
}

const socketRechecks = new WeakMap<UtsSocket, Promise<boolean>>();

export type RevalidateUtsSocketOptions = {
  force?: boolean;
  persist?: (patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'>) => void;
};

function closeQuietly(socket: UtsSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Already closed.
  }
}

export async function revalidateUtsSocket(
  socket: UtsSocket,
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker,
  close: (code: number, reason: string) => void = (code, reason) =>
    closeQuietly(socket, code, reason),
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
      }
      invalidateUtsSocketLiveness(socket);
      return true;
    })
    .finally(() => socketRechecks.delete(socket));
  socketRechecks.set(socket, pending);
  return pending;
}

export async function recheckUtsSockets(
  sockets: readonly UtsSocket[],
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
