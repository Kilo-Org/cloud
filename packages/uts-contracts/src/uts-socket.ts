import { z } from 'zod';

/** Verified source records accompany UTS-backed socket upgrades on internal headers. */
export const UTS_SOCKET_SID_HEADER = 'x-kilo-uts-sid';
export const UTS_SOCKET_SUB_HEADER = 'x-kilo-uts-sub';
export const UTS_SOCKET_ISSUED_AT_HEADER = 'x-kilo-uts-issued-at';
export const UTS_SOCKET_EXPIRES_AT_HEADER = 'x-kilo-uts-expires-at';
export const UTS_SOCKET_KID_HEADER = 'x-kilo-uts-kid';
export const UTS_SOCKET_ORG_HEADER = 'x-kilo-uts-org';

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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANONICAL_POSITIVE_INTEGER = /^[1-9]\d*$/;

const SocketSubSchema = z.string().min(1).max(256);
const SocketSidSchema = z.string().regex(UUID_PATTERN);
const SocketIssuedAtSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const SocketExpiresAtSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const SocketKidSchema = z.string().min(1).max(255);
const SocketOrgSchema = z.string().min(1).max(255);

/** The redeemed grant record forwarded between services on internal headers. */
export const utsSocketRecordSchema = z.object({
  sub: SocketSubSchema,
  sid: SocketSidSchema,
  issuedAt: SocketIssuedAtSchema,
  expiresAt: SocketExpiresAtSchema.optional(),
  kid: SocketKidSchema.optional(),
  org: SocketOrgSchema.optional(),
});

export type UtsSocketRecord = z.infer<typeof utsSocketRecordSchema>;

/** A UTS access token's verified session metadata, with its required token expiry. */
export const utsSessionSchema = z.object({
  sub: SocketSubSchema,
  sid: SocketSidSchema,
  issuedAt: SocketIssuedAtSchema,
  expiresAt: SocketExpiresAtSchema,
  kid: SocketKidSchema.optional(),
  org: SocketOrgSchema.optional(),
});

export type UtsSession = z.infer<typeof utsSessionSchema>;

/** Set the internal UTS socket headers on a forwarded WebSocket upgrade. */
export function setUtsSocketHeaders(headers: Headers, record?: UtsSocketRecord): void {
  headers.delete(UTS_SOCKET_SID_HEADER);
  headers.delete(UTS_SOCKET_SUB_HEADER);
  headers.delete(UTS_SOCKET_ISSUED_AT_HEADER);
  headers.delete(UTS_SOCKET_EXPIRES_AT_HEADER);
  headers.delete(UTS_SOCKET_KID_HEADER);
  headers.delete(UTS_SOCKET_ORG_HEADER);
  if (!record) return;
  headers.set(UTS_SOCKET_SID_HEADER, record.sid);
  headers.set(UTS_SOCKET_SUB_HEADER, record.sub);
  headers.set(UTS_SOCKET_ISSUED_AT_HEADER, String(record.issuedAt));
  if (record.expiresAt !== undefined) {
    headers.set(UTS_SOCKET_EXPIRES_AT_HEADER, String(record.expiresAt));
  }
  if (record.kid !== undefined) headers.set(UTS_SOCKET_KID_HEADER, record.kid);
  if (record.org !== undefined) headers.set(UTS_SOCKET_ORG_HEADER, record.org);
}

function parsePositiveInteger(raw: string | null): number | null {
  if (raw === null || !CANONICAL_POSITIVE_INTEGER.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export type UtsSocketHeaderState =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; record: UtsSocketRecord };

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
    headers.has(UTS_SOCKET_KID_HEADER) ||
    headers.has(UTS_SOCKET_ORG_HEADER);
  if (!present) return { kind: 'none' };

  const parsed = utsSocketRecordSchema.safeParse({
    sid: headers.get(UTS_SOCKET_SID_HEADER),
    sub: headers.get(UTS_SOCKET_SUB_HEADER),
    issuedAt: parsePositiveInteger(headers.get(UTS_SOCKET_ISSUED_AT_HEADER)),
    ...(headers.has(UTS_SOCKET_EXPIRES_AT_HEADER)
      ? { expiresAt: parsePositiveInteger(headers.get(UTS_SOCKET_EXPIRES_AT_HEADER)) }
      : {}),
    ...(headers.has(UTS_SOCKET_KID_HEADER) ? { kid: headers.get(UTS_SOCKET_KID_HEADER) } : {}),
    ...(headers.has(UTS_SOCKET_ORG_HEADER) ? { org: headers.get(UTS_SOCKET_ORG_HEADER) } : {}),
  });
  return parsed.success ? { kind: 'valid', record: parsed.data } : { kind: 'invalid' };
}

/** The UTS socket record a forwarded upgrade carries, or null for legacy or malformed headers. */
export function utsSocketRecordFromHeaders(headers: Headers): UtsSocketRecord | null {
  const state = utsSocketHeaderState(headers);
  return state.kind === 'valid' ? state.record : null;
}

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

export type UtsSocketRevocationChecker = (
  record: UtsSocketRecord
) => Promise<UtsSocketRevocationOutcome>;

/** The persisted liveness fields one UTS socket attachment carries. */
export const utsSocketLivenessSchema = z.object({
  utsSid: SocketSidSchema.optional(),
  utsSub: SocketSubSchema.optional(),
  utsIssuedAt: SocketIssuedAtSchema.optional(),
  utsExpiresAt: SocketExpiresAtSchema.optional(),
  utsKid: SocketKidSchema.optional(),
  utsOrg: SocketOrgSchema.optional(),
  utsAuthorizedAt: z.number().int().nonnegative().optional(),
  utsRevocationCheckedAt: z.number().int().nonnegative().optional(),
});

export type UtsSocketLivenessState = z.infer<typeof utsSocketLivenessSchema>;

export function utsSocketLiveness(
  record: UtsSocketRecord | UtsSession | null | undefined
): UtsSocketLivenessState {
  if (record === null || record === undefined) return {};
  const now = Date.now();
  return {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    ...(record.expiresAt !== undefined ? { utsExpiresAt: record.expiresAt } : {}),
    ...(record.kid !== undefined ? { utsKid: record.kid } : {}),
    ...(record.org !== undefined ? { utsOrg: record.org } : {}),
    utsAuthorizedAt: now,
    utsRevocationCheckedAt: now,
  };
}

/**
 * Reads the liveness fields out of an existing socket attachment. A non-UTS attachment yields
 * none; an attachment that names a UTS session but fails validation yields a fail-closed state so
 * gates reject it instead of treating it as legacy.
 */
export function readUtsSocketLiveness(value: unknown): UtsSocketLivenessState {
  if (typeof value !== 'object' || value === null || !('utsSid' in value)) return {};
  const parsed = utsSocketLivenessSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const sid = (value as { utsSid?: unknown }).utsSid;
  return { utsSid: typeof sid === 'string' ? sid : 'invalid' };
}

function authorizationDeadline(state: UtsSocketLivenessState): number {
  if (state.utsAuthorizedAt === undefined && state.utsIssuedAt === undefined) return 0;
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

export type UtsSocketGateResult =
  | { action: 'allow'; patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'> }
  | { action: 'close'; closeCode: number; reason: string };

/**
 * Decide whether one frame may cross a UTS socket now. A due recheck is awaited before the frame:
 * only a confirmed `live` result advances `utsRevocationCheckedAt`, to the post-check confirmation
 * time. An unavailable feed closes the socket with a retryable code so the client reconnects with
 * a fresh ticket instead of silently losing frames; a revoked grant or a passed deadline closes it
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
  if (outcome === 'revoked') {
    return { action: 'close', closeCode: 1008, reason: 'Session revoked' };
  }
  if (utsSocketUncheckedGap(state, confirmedAt)) {
    return {
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    };
  }
  if (outcome === 'live') {
    // A live confirmation inside the unchecked-gap window advances the check timestamp; a check
    // slow enough to cross the gap was closed above.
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
