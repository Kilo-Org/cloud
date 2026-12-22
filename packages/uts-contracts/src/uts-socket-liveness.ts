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

/** A UTS socket record whose signed grant expiry is present. */
export type UtsSocketSessionRecord = UtsSocketRecord & { expiresAt: number };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const utsSocketRecordSchema = z.object({
  sub: z.string().min(1).max(256),
  sid: z.string().regex(UUID_PATTERN),
  issuedAt: z.number().int().positive(),
  expiresAt: z.number().int().positive().optional(),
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
  | { kind: 'valid'; record: UtsSocketSessionRecord };

function parseSocketHeaders(
  headers: Headers,
  requireExpiresAt: boolean
): UtsSocketHeaderState | UtsSocketRecord {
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
  const expiresRaw = headers.get(UTS_SOCKET_EXPIRES_AT_HEADER);
  const expiresAt = expiresRaw === null ? undefined : parsePositiveInteger(expiresRaw);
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
    (requireExpiresAt
      ? expiresAt === null || expiresAt === undefined
      : expiresRaw !== null && expiresAt === null) ||
    !kidValid
  ) {
    return { kind: 'invalid' };
  }
  return {
    sub,
    sid,
    issuedAt,
    ...(expiresAt !== null && expiresAt !== undefined ? { expiresAt } : {}),
    ...(kid !== null ? { kid } : {}),
  };
}

/**
 * Reads the internal UTS socket headers. Legacy upgrades carry none; any UTS header at all makes
 * the record mandatory, so a partial or malformed internal header set is refused rather than
 * treated as a legacy socket.
 */
export function utsSocketHeaderState(headers: Headers): UtsSocketHeaderState {
  const parsed = parseSocketHeaders(headers, true);
  if (typeof parsed === 'object' && 'kind' in parsed) return parsed;
  if (parsed.expiresAt === undefined) return { kind: 'invalid' };
  return { kind: 'valid', record: { ...parsed, expiresAt: parsed.expiresAt } };
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy or malformed headers. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const parsed = parseSocketHeaders(headers, false);
  return typeof parsed === 'object' && !('kind' in parsed) ? parsed : null;
}

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

export type UtsSocketRevocationChecker = (
  record: UtsSocketRecord
) => Promise<UtsSocketRevocationOutcome>;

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

export function utsSocketLiveness(record: UtsSocketRecord | null): UtsSocketLivenessState {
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

/** The socket record named by persisted liveness fields, or null when a required field is missing. */
export function utsSocketRecordFromLiveness(state: UtsSocketLivenessState): UtsSocketRecord | null {
  const {
    utsSub: sub,
    utsSid: sid,
    utsIssuedAt: issuedAt,
    utsExpiresAt: expiresAt,
    utsKid: kid,
  } = state;
  if (sub === undefined || sid === undefined || issuedAt === undefined) return null;
  return {
    sub,
    sid,
    issuedAt,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(kid !== undefined ? { kid } : {}),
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

export type UtsSocketGateResult =
  | { action: 'allow'; patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'> }
  | { action: 'close'; closeCode: number; reason: string };

/**
 * Decide whether one frame may cross a UTS socket now. A due recheck is
 * awaited before the frame: only a confirmed `live` result advances
 * `utsRevocationCheckedAt`, to the confirmation time rather than the request
 * start. After the await, both expiry and the unchecked-gap bound are
 * re-evaluated at that confirmation time so a slow check cannot revive a
 * socket that crossed either bound. An unavailable feed closes the socket with
 * a retryable code so the client reconnects with a fresh ticket instead of
 * silently losing frames; a revoked grant or a passed deadline closes it as an
 * auth failure.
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
      patch: { utsRevocationCheckedAt: confirmedAt },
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
