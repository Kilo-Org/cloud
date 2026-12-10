import { createUtsUserGate } from '@kilocode/worker-uts-auth';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';

/**
 * Liveness for a WebSocket a one-use UTS entry ticket opened. Redemption
 * proves the source grant or browser session was live at connect time only;
 * the socket outlives that statement, so the server forwards the redeemed
 * grant (`sid`) to the Durable Object on internal headers and the socket
 * owners recheck it against the UTS revocation feed while the socket lives.
 */
export const UTS_SOCKET_SID_HEADER = 'x-kilo-uts-sid';
export const UTS_SOCKET_SUB_HEADER = 'x-kilo-uts-sub';
export const UTS_SOCKET_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/**
 * Retryable close for a socket whose revocation check could not run. It is
 * deliberately not an auth-failure code (1008/4001): clients reconnect with
 * a fresh ticket and replay fills any gap.
 */
export const UTS_SOCKET_RETRY_CLOSE_CODE = 1013;

/**
 * How long a persisted uncertain authorization may linger before it closes
 * as expired even without a fresh feed answer.
 */
export const UTS_SOCKET_UNCERTAIN_GRACE_MS = 5 * 60_000;

/**
 * The longest one ticket redemption may authorize a socket. The redemption
 * carries no grant expiry, so the socket re-authorizes by reconnecting with
 * a fresh ticket instead of outliving its session indefinitely.
 */
export const UTS_SOCKET_AUTHORIZATION_DEADLINE_MS = 12 * 60 * 60_000;

export type UtsSocketRecord = { sub: string; sid: string; issuedAt: number; expiresAt?: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade. */
export function setUtsSocketHeaders(headers: Headers, record?: UtsSocketRecord): void {
  headers.delete(UTS_SOCKET_EXPIRES_AT_HEADER);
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
  if (expiry === null) return { sub, sid, issuedAt };
  const expiresAt = Number(expiry);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return null;
  return { sub, sid, issuedAt, expiresAt };
}

// `checkSession` reads only the feed configuration; the route table exists
// for the gate's shape and is never decided on here.
const gate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    read: { scope: 'cloud-agent-next:sessions.read', requiresSession: true, org: 'forbidden' },
  },
});

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

/** Whether a socket's bounded authorization deadline has passed. */
export function utsSocketAuthorizationExpired(state: UtsSocketLivenessState, now: number): boolean {
  if (state.utsSid === undefined) return false;
  const authorizedAt = state.utsAuthorizedAt ?? (state.utsIssuedAt ?? 0) * 1000;
  return (
    now >=
    Math.min(
      authorizedAt + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
      (state.utsExpiresAt ?? Infinity) * 1000
    )
  );
}

/** Whether a socket is due a revocation recheck before its next frame. */
export function utsSocketRecheckDue(state: UtsSocketLivenessState, now: number): boolean {
  if (state.utsSid === undefined) return false;
  return (
    state.utsUncertainSince !== undefined ||
    now - (state.utsRevocationCheckedAt ?? 0) >= UTS_SOCKET_RECHECK_INTERVAL_MS
  );
}

/** Rechecks one record against the UTS revocation feed. */
export async function checkUtsSocketRevocation(
  env: { ENVIRONMENT?: string; UTS_FEED?: UtsFeedBinding },
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord
): Promise<UtsSocketRevocationOutcome> {
  const result = await gate.checkSession(
    record,
    { environment: env.ENVIRONMENT, feed: env.UTS_FEED },
    { waitUntil }
  );
  if (result.ok) return 'live';
  return result.status === 401 ? 'revoked' : 'unavailable';
}

export type UtsSocketRevocationChecker = (
  record: UtsSocketRecord
) => Promise<UtsSocketRevocationOutcome>;

/** The persisted liveness fields one UTS socket attachment carries. */
export type UtsSocketLivenessState = {
  utsSid?: string;
  utsSub?: string;
  utsIssuedAt?: number;
  utsExpiresAt?: number;
  utsAuthorizedAt?: number;
  utsRevocationCheckedAt?: number;
  utsUncertainSince?: number;
};

export type UtsSocketGateResult = {
  action: 'allow' | 'close';
  patch: Partial<UtsSocketLivenessState>;
  reason?: string;
  closeCode?: number;
};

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
  now: number = Date.now()
): Promise<UtsSocketGateResult> {
  if (state.utsSid === undefined || state.utsSub === undefined || state.utsIssuedAt === undefined) {
    return { action: 'allow', patch: {} };
  }
  if (utsSocketAuthorizationExpired(state, now)) {
    return { action: 'close', patch: {}, reason: 'Session expired' };
  }
  const uncertainSince = state.utsUncertainSince;
  if (uncertainSince !== undefined && now - uncertainSince >= UTS_SOCKET_UNCERTAIN_GRACE_MS) {
    return { action: 'close', patch: {}, reason: 'Session expired' };
  }
  const due =
    uncertainSince !== undefined ||
    now - (state.utsRevocationCheckedAt ?? 0) >= UTS_SOCKET_RECHECK_INTERVAL_MS;
  if (!due) return { action: 'allow', patch: {} };
  const outcome = await check().catch((): UtsSocketRevocationOutcome => 'unavailable');
  if (utsSocketAuthorizationExpired(state, Date.now())) {
    return { action: 'close', patch: {}, reason: 'Session expired' };
  }
  if (outcome === 'live') {
    return {
      action: 'allow',
      patch: { utsRevocationCheckedAt: now, utsUncertainSince: undefined },
    };
  }
  if (outcome === 'revoked') {
    return { action: 'close', patch: {}, reason: 'Session revoked' };
  }
  return {
    action: 'close',
    closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
    patch: { utsUncertainSince: uncertainSince ?? now },
    reason: 'Session check unavailable',
  };
}
