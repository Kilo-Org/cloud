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

/** How often an open UTS socket rechecks its grant against the feed. */
export const UTS_SOCKET_RECHECK_INTERVAL_MS = 30_000;

/**
 * The record a revocation recheck answers for. `issuedAt` is the redemption
 * time in Unix seconds: redemption already proved the grant live then, so a
 * subject-wide revocation stamped after it also ends the socket.
 */
export type UtsSocketRecord = { sub: string; sid: string; issuedAt: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade. */
export function setUtsSocketHeaders(headers: Headers, record: UtsSocketRecord): void {
  headers.set(UTS_SOCKET_SID_HEADER, record.sid);
  headers.set(UTS_SOCKET_SUB_HEADER, record.sub);
  headers.set(UTS_SOCKET_ISSUED_AT_HEADER, String(record.issuedAt));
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
  return { sub, sid, issuedAt };
}

// `checkSession` reads only the feed configuration; the route table exists
// for the gate's shape and is never decided on here.
const gate = createUtsUserGate({
  audience: 'cloud-agent-next',
  routes: {
    read: { scope: 'cloud-agent-next:sessions.read', requiresSession: true, org: 'forbidden' },
  },
});

/**
 * True only when the feed positively revokes the record (401). An
 * unavailable feed (503) keeps the socket open and the next interval
 * retries: it proves nothing about the grant.
 */
export async function isUtsSocketRevoked(
  env: { ENVIRONMENT?: string; UTS_FEED?: UtsFeedBinding },
  waitUntil: (promise: Promise<unknown>) => void,
  record: UtsSocketRecord
): Promise<boolean> {
  const result = await gate.checkSession(
    record,
    { environment: env.ENVIRONMENT, feed: env.UTS_FEED },
    { waitUntil }
  );
  return !result.ok && result.status === 401;
}

export type UtsSocketRevocationChecker = (record: UtsSocketRecord) => Promise<boolean>;
