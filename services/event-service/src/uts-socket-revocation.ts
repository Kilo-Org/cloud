import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  createUtsUserGate,
  stsFeedAuthFromEnv,
  type StsFeedEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
} from '@kilocode/worker-uts-auth';
import { z } from 'zod';

/** Verified source records accompany UTS-backed socket upgrades on internal headers. */
export const UTS_SOCKET_SID_HEADER = 'x-kilo-uts-sid';
export const UTS_SOCKET_SUB_HEADER = 'x-kilo-uts-sub';
export const UTS_SOCKET_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
const UTS_SOCKET_KID_HEADER = 'x-kilo-uts-kid';

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/**
 * Retryable close for a socket whose revocation check could not run. It is
 * deliberately not an auth-failure code (1008/4001): clients reconnect with
 * a fresh ticket and replay fills any gap.
 */
export const UTS_SOCKET_RETRY_CLOSE_CODE = 1013;

export const UTS_SOCKET_MAX_UNCHECKED_MS = 5 * 60 * 1000;

/** Even a live source cannot authorize one socket past this cap. */
export const UTS_SOCKET_AUTHORIZATION_DEADLINE_MS = 12 * 60 * 60_000;

export type UtsSocketRecord = {
  sub: string;
  sid: string;
  issuedAt: number;
  expiresAt?: number;
  kid?: string;
};

export const utsSocketRecordSchema = z.object({
  sub: z.string().min(1).max(256),
  sid: z.uuid(),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().optional(),
  kid: z.string().min(1).optional(),
});

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade. */
export function setUtsSocketHeaders(headers: Headers, record?: UtsSocketRecord): void {
  headers.delete(UTS_SOCKET_EXPIRES_AT_HEADER);
  headers.delete(UTS_SOCKET_KID_HEADER);
  if (!record) {
    headers.delete(UTS_SOCKET_SID_HEADER);
    headers.delete(UTS_SOCKET_SUB_HEADER);
    headers.delete(UTS_SOCKET_ISSUED_AT_HEADER);
    return;
  }
  headers.set(UTS_SOCKET_SID_HEADER, record.sid);
  headers.set(UTS_SOCKET_SUB_HEADER, record.sub);
  headers.set(UTS_SOCKET_ISSUED_AT_HEADER, String(record.issuedAt));
  if (record.expiresAt !== undefined)
    headers.set(UTS_SOCKET_EXPIRES_AT_HEADER, String(record.expiresAt));
  if (record.kid !== undefined) headers.set(UTS_SOCKET_KID_HEADER, record.kid);
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy tickets. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const sid = headers.get(UTS_SOCKET_SID_HEADER);
  const sub = headers.get(UTS_SOCKET_SUB_HEADER);
  const issuedAt = Number(headers.get(UTS_SOCKET_ISSUED_AT_HEADER));
  if (
    sid === null ||
    !UUID_PATTERN.test(sid) ||
    sub === null ||
    sub.length === 0 ||
    sub.length > 256 ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt <= 0
  ) {
    return null;
  }
  const expiry = headers.get(UTS_SOCKET_EXPIRES_AT_HEADER);
  const expiresAt = expiry === null ? undefined : Number(expiry);
  if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= 0)) return null;
  const kid = headers.get(UTS_SOCKET_KID_HEADER) ?? undefined;
  return { sub, sid, issuedAt, expiresAt, kid };
}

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

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

/** Rechecks one record against the UTS revocation feed. */
export async function checkUtsSocketRevocation(
  env: EventServiceFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord
): Promise<UtsSocketRevocationOutcome> {
  const { sub, sid, issuedAt, kid } = record;
  const config = eventServiceFeedEnv(env);
  const result =
    kid === undefined
      ? await eventServiceUserGate.checkSession({ sub, sid, issuedAt }, config, { waitUntil })
      : await eventServiceUserGate.checkTokenRecord({ sub, sid, issuedAt, kid }, config, waitUntil);
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}

export type UtsSocketRevocationChecker = (
  record: UtsSocketRecord
) => Promise<UtsSocketRevocationOutcome>;

/** The persisted liveness fields one UTS socket attachment carries. */
export const utsSocketLivenessSchema = z.object({
  utsSid: z.uuid().optional(),
  utsSub: z.string().min(1).max(256).optional(),
  utsIssuedAt: z.number().int().positive().optional(),
  utsExpiresAt: z.number().int().positive().optional(),
  utsKid: z.string().min(1).optional(),
  utsAuthorizedAt: z.number().int().nonnegative().optional(),
  utsRevocationCheckedAt: z.number().int().nonnegative().optional(),
});

export type UtsSocketLivenessState = z.infer<typeof utsSocketLivenessSchema>;

export function utsSocketLiveness(record: UtsSocketRecord | null): UtsSocketLivenessState {
  if (record === null) return {};
  const now = Date.now();
  return {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    utsExpiresAt: record.expiresAt,
    utsKid: record.kid,
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now,
  };
}

function authorizationDeadline(state: UtsSocketLivenessState): number {
  const authorizedAt = state.utsAuthorizedAt ?? (state.utsIssuedAt ?? 0) * 1000;
  return Math.min(
    authorizedAt + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
    (state.utsExpiresAt ?? Infinity) * 1000
  );
}

export function utsSocketAuthorizationExpired(state: UtsSocketLivenessState, now: number): boolean {
  return state.utsSid !== undefined && now >= authorizationDeadline(state);
}

function lastCheck(state: UtsSocketLivenessState): number {
  return state.utsRevocationCheckedAt ?? state.utsAuthorizedAt ?? (state.utsIssuedAt ?? 0) * 1000;
}

export function utsSocketUncheckedGap(state: UtsSocketLivenessState, now: number): boolean {
  return state.utsSid !== undefined && now - lastCheck(state) > UTS_SOCKET_MAX_UNCHECKED_MS;
}

/** Whether a socket is due a revocation recheck before its next frame. */
export function utsSocketRecheckDue(state: UtsSocketLivenessState, now: number): boolean {
  if (state.utsSid === undefined) return false;
  return now - lastCheck(state) >= UTS_SOCKET_RECHECK_INTERVAL_MS;
}

export type UtsSocketGateResult =
  | { action: 'allow'; patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'> }
  | { action: 'close'; closeCode: number; reason: string };

/**
 * Decide whether one frame may cross a UTS socket now. A due recheck is
 * awaited before the frame: only a confirmed `live` result advances
 * `utsRevocationCheckedAt`. An unavailable feed closes the socket with a
 * retryable code so the client reconnects with a fresh ticket instead of
 * silently losing frames; a revoked grant or a passed deadline closes it
 * as an auth failure.
 */
export async function gateUtsSocketFrame(
  state: UtsSocketLivenessState,
  check: () => Promise<UtsSocketRevocationOutcome>,
  now: number = Date.now(),
  forceRecheck = false
): Promise<UtsSocketGateResult> {
  if (state.utsSid === undefined) {
    return { action: 'allow', patch: {} };
  }
  if (utsSocketAuthorizationExpired(state, now)) {
    return { action: 'close', closeCode: 1008, reason: 'Session expired' };
  }
  if (utsSocketUncheckedGap(state, now)) {
    return {
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    };
  }
  if (!forceRecheck && !utsSocketRecheckDue(state, now)) return { action: 'allow', patch: {} };
  const outcome = await Promise.resolve()
    .then(check)
    .catch((): UtsSocketRevocationOutcome => 'unavailable');
  const confirmedAt = Date.now();
  if (utsSocketAuthorizationExpired(state, confirmedAt)) {
    return { action: 'close', closeCode: 1008, reason: 'Session expired' };
  }
  if (utsSocketUncheckedGap(state, confirmedAt)) {
    return {
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    };
  }
  if (outcome === 'live') {
    return {
      action: 'allow',
      patch: { utsRevocationCheckedAt: now },
    };
  }
  if (outcome === 'revoked') {
    return { action: 'close', closeCode: 1008, reason: 'Session revoked' };
  }
  return {
    action: 'close',
    closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
    reason: 'Session check unavailable',
  };
}

function checkUtsSocketAttachment(
  state: UtsSocketLivenessState,
  check: UtsSocketRevocationChecker
): Promise<UtsSocketRevocationOutcome> {
  const { utsSub: sub, utsSid: sid, utsIssuedAt: issuedAt, utsKid: kid } = state;
  if (sub === undefined || sid === undefined || issuedAt === undefined) {
    return Promise.resolve('unavailable');
  }
  return check({ sub, sid, issuedAt, kid });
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

export function nextUtsLivenessAlarm(state: UtsSocketLivenessState): number | null {
  if (state.utsSid === undefined) return null;
  return Math.min(authorizationDeadline(state), lastCheck(state) + UTS_SOCKET_RECHECK_INTERVAL_MS);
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

const CLOSE_REASON_MAX_BYTES = 123;

function sendableCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  if ((code >= 1001 && code <= 1003) || (code >= 1007 && code <= 1014)) return code;
  return 1000;
}

function sendableCloseReason(reason: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(reason).length <= CLOSE_REASON_MAX_BYTES) return reason;
  let kept = '';
  let bytes = 0;
  for (const char of reason) {
    bytes += encoder.encode(char).length;
    if (bytes > CLOSE_REASON_MAX_BYTES) break;
    kept += char;
  }
  return kept;
}

/** Closes with a sendable code and reason; a socket that already closed is left as it is. */
export function closeWebSocketQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(sendableCloseCode(code), sendableCloseReason(reason));
  } catch {
    // Already closed.
  }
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
