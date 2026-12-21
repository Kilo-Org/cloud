import { EVENT_SERVICE_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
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
export const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
export const UTS_SOCKET_KID_HEADER = 'x-kilo-uts-kid';

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/**
 * Retryable close for a socket whose revocation check could not run. It is
 * deliberately not an auth-failure code (1008/4001): clients reconnect with
 * a fresh ticket and replay fills any gap.
 */
export const UTS_SOCKET_RETRY_CLOSE_CODE = 1013;

/** A socket that goes longer than this without a confirmed revocation check is closed. */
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

/** A UTS access token's verified session metadata, with its required token expiry. */
export type UtsSession = UtsSocketRecord & { expiresAt: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The UTS contract of `POST /connect-ticket` and the revocation rechecks of its sockets: the
 * ticket opens the caller's own event stream, so a token bound to an organization or acting for
 * someone else is refused.
 */
export const eventServiceUserGate = createUtsUserGate({
  audience: EVENT_SERVICE_AUDIENCE,
  routes: {
    connectTicket: {
      scope: EVENT_SERVICE_EVENTS_SUBSCRIBE_SCOPE,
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

export const utsSessionSchema = z.object({
  sub: z.string().min(1).max(256),
  sid: z.string().regex(UUID_PATTERN),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  kid: z.string().min(1).max(255).optional(),
});

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade. */
export function setUtsSocketHeaders(headers: Headers, record?: UtsSocketRecord): void {
  headers.delete(UTS_SOCKET_SID_HEADER);
  headers.delete(UTS_SOCKET_SUB_HEADER);
  headers.delete(UTS_SOCKET_ISSUED_AT_HEADER);
  headers.delete(UTS_SOCKET_EXPIRES_AT_HEADER);
  headers.delete(UTS_SOCKET_KID_HEADER);
  if (!record) return;
  headers.set(UTS_SOCKET_SID_HEADER, record.sid);
  headers.set(UTS_SOCKET_SUB_HEADER, record.sub);
  headers.set(UTS_SOCKET_ISSUED_AT_HEADER, String(record.issuedAt));
  if (record.expiresAt !== undefined) {
    headers.set(UTS_SOCKET_EXPIRES_AT_HEADER, String(record.expiresAt));
  }
  if (record.kid !== undefined) headers.set(UTS_SOCKET_KID_HEADER, record.kid);
}

function parsePositiveInteger(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export type UtsSocketHeaderState =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; record: UtsSession };

/**
 * Reads the internal UTS socket headers. Legacy upgrades carry none; any UTS header at all makes
 * the record mandatory, so a partial or malformed internal header set is refused rather than
 * treated as a legacy socket.
 */
export function utsSocketHeaderState(headers: Headers): UtsSocketHeaderState {
  const present =
    headers.has(UTS_SOCKET_SID_HEADER) ||
    headers.has(UTS_SOCKET_SUB_HEADER) ||
    headers.has(UTS_SOCKET_ISSUED_AT_HEADER) ||
    headers.has(UTS_SOCKET_EXPIRES_AT_HEADER) ||
    headers.has(UTS_SOCKET_KID_HEADER);
  if (!present) return { kind: 'none' };

  const sid = headers.get(UTS_SOCKET_SID_HEADER);
  const sub = headers.get(UTS_SOCKET_SUB_HEADER);
  const issuedAt = parsePositiveInteger(headers.get(UTS_SOCKET_ISSUED_AT_HEADER));
  const expiresAt = parsePositiveInteger(headers.get(UTS_SOCKET_EXPIRES_AT_HEADER));
  const kid = headers.get(UTS_SOCKET_KID_HEADER);
  const kidValid =
    !headers.has(UTS_SOCKET_KID_HEADER) || (kid !== null && kid.length > 0 && kid.length <= 255);
  if (
    sid === null ||
    !UUID_PATTERN.test(sid) ||
    sub === null ||
    sub.length === 0 ||
    sub.length > 256 ||
    issuedAt === null ||
    expiresAt === null ||
    !kidValid
  ) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'valid',
    record: {
      sub,
      sid,
      issuedAt,
      expiresAt,
      ...(kid !== null ? { kid } : {}),
    },
  };
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy or malformed headers. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const state = utsSocketHeaderState(headers);
  return state.kind === 'valid' ? state.record : null;
}

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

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
  const { sub, sid, issuedAt, kid } = record;
  const config = eventServiceFeedEnv(env);
  const result =
    kid === undefined
      ? await eventServiceUserGate.checkSession({ sub, sid, issuedAt }, config, { waitUntil, feed })
      : await eventServiceUserGate.checkTokenRecord(
          { sub, sid, issuedAt, kid },
          config,
          waitUntil,
          feed
        );
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}

export function checkUtsSessionRevocation(
  env: EventServiceFeedEnv,
  record: UtsSocketRecord,
  waitUntil: (promise: Promise<unknown>) => void,
  feed: 'refresh' | 'held-only' = 'refresh'
): Promise<UtsSocketRevocationOutcome> {
  return checkUtsSocketRevocation(env, waitUntil, record, feed);
}

/** The persisted liveness fields one UTS socket attachment carries. */
export const utsSocketLivenessSchema = z.object({
  utsSid: z.string().regex(UUID_PATTERN).optional(),
  utsSub: z.string().min(1).max(256).optional(),
  utsIssuedAt: z.number().int().positive().optional(),
  utsExpiresAt: z.number().int().positive().optional(),
  utsKid: z.string().min(1).optional(),
  utsAuthorizedAt: z.number().int().nonnegative().optional(),
  utsRevocationCheckedAt: z.number().int().nonnegative().optional(),
});

export type UtsSocketLivenessState = z.infer<typeof utsSocketLivenessSchema>;

export function utsSocketLiveness(record: UtsSession | null): UtsSocketLivenessState {
  if (record === null) return {};
  const now = Date.now();
  return {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    ...(record.expiresAt !== undefined ? { utsExpiresAt: record.expiresAt } : {}),
    ...(record.kid !== undefined ? { utsKid: record.kid } : {}),
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now,
  };
}

/** Reads the liveness fields out of an existing socket attachment, preserving unknown fields. */
export function readUtsSocketLiveness(value: unknown): UtsSocketLivenessState {
  if (typeof value !== 'object' || value === null || !('utsSid' in value)) return {};
  const parsed = utsSocketLivenessSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const sid = (value as { utsSid?: unknown }).utsSid;
  return { utsSid: typeof sid === 'string' ? sid : 'invalid' };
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

export function nextUtsLivenessAlarm(state: UtsSocketLivenessState): number | null {
  if (state.utsSid === undefined) return null;
  return Math.min(authorizationDeadline(state), lastCheck(state) + UTS_SOCKET_RECHECK_INTERVAL_MS);
}

export function nextUtsSocketAlarm(states: Iterable<UtsSocketLivenessState>): number | null {
  let at = Infinity;
  for (const state of states) {
    const socketAt = nextUtsLivenessAlarm(state);
    if (socketAt !== null) at = Math.min(at, socketAt);
  }
  return Number.isFinite(at) ? at : null;
}

export type UtsSocketRevocationChecker = (
  record: UtsSocketRecord
) => Promise<UtsSocketRevocationOutcome>;

export type UtsSocketGateResult =
  | { action: 'allow'; patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'> }
  | { action: 'close'; closeCode: number; reason: string };

/**
 * Decide whether one frame may cross a UTS socket now. A due recheck is awaited before the frame:
 * only a confirmed `live` result advances `utsRevocationCheckedAt`. An unavailable feed closes the
 * socket with a retryable code so the client reconnects with a fresh ticket instead of silently
 * losing frames; a revoked grant or a passed deadline closes it as an auth failure.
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
  if (outcome === 'revoked') {
    return { action: 'close', closeCode: 1008, reason: 'Session revoked' };
  }
  if (outcome === 'live') {
    // Liveness was confirmed at `confirmedAt`, so a slow check that crossed the unchecked
    // gap still leaves the socket freshly checked rather than in a gap.
    return {
      action: 'allow',
      patch: { utsRevocationCheckedAt: confirmedAt },
    };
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
  return check({
    sub,
    sid,
    issuedAt,
    ...(state.utsExpiresAt !== undefined ? { expiresAt: state.utsExpiresAt } : {}),
    ...(kid !== undefined ? { kid } : {}),
  });
}

const socketRechecks = new WeakMap<WebSocket, Promise<boolean>>();

export type RevalidateUtsSocketOptions = {
  force?: boolean;
  persist?: (patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'>) => void;
};

function closeSocketQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // The socket already closed.
  }
}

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
