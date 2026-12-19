import {
  stsFeedAuthFromEnv,
  type UserBearerEnv,
  type UtsFeedBinding,
  type UtsUserGate,
} from '@kilocode/worker-uts-auth';
import type { BrokerProofEnv } from '@kilocode/secrets-client';

/** Verified UTS session metadata carried by an upgrade from ticket redemption to the user DO. */
export type UtsSessionRecord = {
  sub: string;
  sid: string;
  issuedAt: number;
  expiresAt: number;
  kid?: string;
};

/** Verified source records accompany UTS-backed socket upgrades on internal headers. */
const UTS_SOCKET_SID_HEADER = 'x-kilo-uts-sid';
const UTS_SOCKET_SUB_HEADER = 'x-kilo-uts-sub';
const UTS_SOCKET_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
const UTS_SOCKET_KID_HEADER = 'x-kilo-uts-kid';
const UTS_SOCKET_HEADERS = [
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SUB_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
] as const;

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/** Retryable close for a socket whose revocation check could not run. */
export const UTS_SOCKET_RETRY_CLOSE_CODE = 1013;

/** An unchecked socket is closed after this gap even while its token is unexpired. */
export const UTS_SOCKET_MAX_UNCHECKED_MS = 5 * 60 * 1000;

/** Even a live source cannot authorize one socket past this cap. */
export const UTS_SOCKET_AUTHORIZATION_DEADLINE_MS = 12 * 60 * 60_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade, stripping any client copy. */
export function setUtsSocketHeaders(headers: Headers, record?: UtsSessionRecord): void {
  for (const header of UTS_SOCKET_HEADERS) headers.delete(header);
  if (!record) return;
  headers.set(UTS_SOCKET_SID_HEADER, record.sid);
  headers.set(UTS_SOCKET_SUB_HEADER, record.sub);
  headers.set(UTS_SOCKET_ISSUED_AT_HEADER, String(record.issuedAt));
  headers.set(UTS_SOCKET_EXPIRES_AT_HEADER, String(record.expiresAt));
  if (record.kid !== undefined) headers.set(UTS_SOCKET_KID_HEADER, record.kid);
}

/** Whether a request carries any internal UTS socket header. */
export function hasUtsSocketHeaders(headers: Headers): boolean {
  return UTS_SOCKET_HEADERS.some(header => headers.has(header));
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy tickets or malformed input. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSessionRecord | null {
  const sid = headers.get(UTS_SOCKET_SID_HEADER);
  const sub = headers.get(UTS_SOCKET_SUB_HEADER);
  const issuedAt = Number(headers.get(UTS_SOCKET_ISSUED_AT_HEADER));
  const expiresAt = Number(headers.get(UTS_SOCKET_EXPIRES_AT_HEADER));
  if (
    sid === null ||
    !UUID_PATTERN.test(sid) ||
    sub === null ||
    sub.length === 0 ||
    sub.length > 255 ||
    !Number.isSafeInteger(issuedAt) ||
    issuedAt <= 0 ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= 0
  ) {
    return null;
  }
  const kid = headers.get(UTS_SOCKET_KID_HEADER) ?? undefined;
  return { sub, sid, issuedAt, expiresAt, ...(kid !== undefined ? { kid } : {}) };
}

/** The persisted liveness fields one UTS socket attachment carries. */
export type UtsSocketLivenessState = {
  utsSid?: string;
  utsSub?: string;
  utsIssuedAt?: number;
  utsExpiresAt?: number;
  utsKid?: string;
  utsAuthorizedAt?: number;
  utsRevocationCheckedAt?: number;
};

export function utsSocketLiveness(
  record: UtsSessionRecord,
  now: number = Date.now()
): UtsSocketLivenessState {
  return {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    utsExpiresAt: record.expiresAt,
    ...(record.kid !== undefined ? { utsKid: record.kid } : {}),
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now,
  };
}

export function utsSocketRecordFromLiveness(
  state: UtsSocketLivenessState
): UtsSessionRecord | null {
  if (
    state.utsSid === undefined ||
    state.utsSub === undefined ||
    state.utsIssuedAt === undefined ||
    state.utsExpiresAt === undefined
  ) {
    return null;
  }
  return {
    sub: state.utsSub,
    sid: state.utsSid,
    issuedAt: state.utsIssuedAt,
    expiresAt: state.utsExpiresAt,
    ...(state.utsKid !== undefined ? { kid: state.utsKid } : {}),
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

export function nextUtsLivenessAlarm(state: UtsSocketLivenessState): number | null {
  if (state.utsSid === undefined) return null;
  return Math.min(authorizationDeadline(state), lastCheck(state) + UTS_SOCKET_RECHECK_INTERVAL_MS);
}

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

export type UtsSocketFeedEnv = BrokerProofEnv & {
  WORKER_ENV?: string;
  UTS_FEED?: UtsFeedBinding;
  STS?: object;
};

function feedEnv(env: UtsSocketFeedEnv): UserBearerEnv {
  return {
    environment: env.WORKER_ENV,
    feed: env.UTS_FEED,
    feedAuth: stsFeedAuthFromEnv(env, env.WORKER_ENV, 'event-service'),
  };
}

/** Rechecks one record against the UTS revocation feed. */
export async function checkUtsSocketRevocation(
  gate: Pick<UtsUserGate<'connectTicket'>, 'checkSession' | 'checkTokenRecord'>,
  env: UtsSocketFeedEnv,
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSessionRecord
): Promise<UtsSocketRevocationOutcome> {
  const bearerEnv = feedEnv(env);
  try {
    const result =
      record.kid === undefined
        ? await gate.checkSession(
            { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt },
            bearerEnv,
            { waitUntil, feed: 'refresh' }
          )
        : await gate.checkTokenRecord(
            { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, kid: record.kid },
            bearerEnv,
            waitUntil,
            'refresh'
          );
    if (result.ok) return 'live';
    return result.status === 401 ? 'revoked' : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

export type UtsSocketGateResult =
  | { action: 'allow'; patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'> }
  | { action: 'close'; closeCode: number; reason: string };

/**
 * Decide whether one frame may cross a UTS socket now. A due recheck is awaited before the
 * frame: only a confirmed `live` result advances `utsRevocationCheckedAt`. An unavailable feed
 * closes the socket with a retryable code so the client reconnects with a fresh ticket instead
 * of silently losing frames; a revoked grant or passed deadline closes it as an auth failure.
 */
export async function gateUtsSocketFrame(
  state: UtsSocketLivenessState,
  check: () => Promise<UtsSocketRevocationOutcome>,
  now: number = Date.now()
): Promise<UtsSocketGateResult> {
  if (state.utsSid === undefined) return { action: 'allow', patch: {} };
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
  if (!utsSocketRecheckDue(state, now)) return { action: 'allow', patch: {} };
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
    return { action: 'allow', patch: { utsRevocationCheckedAt: confirmedAt } };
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
