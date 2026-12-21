import {
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SID_PATTERN,
  UTS_SOCKET_SUB_HEADER,
  utsSessionSchema,
  utsSocketLivenessSchema,
  type UtsSession,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from '@kilocode/uts-contracts';

export {
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_EXPIRES_AT_HEADER,
  UTS_SOCKET_ISSUED_AT_HEADER,
  UTS_SOCKET_KID_HEADER,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  UTS_SOCKET_SID_HEADER,
  UTS_SOCKET_SID_PATTERN,
  UTS_SOCKET_SUB_HEADER,
  utsSessionSchema,
  utsSocketLivenessSchema,
  type UtsSession,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
};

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

export type ParsedUtsSocketHeaders =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; record: UtsSocketRecord };

/**
 * Reads the internal UTS socket headers, with an optional grant expiry. Legacy upgrades carry
 * none; any UTS header at all makes the record mandatory, so a partial or malformed internal
 * header set is refused rather than treated as a legacy socket.
 */
export function parseUtsSocketHeaders(headers: Headers): ParsedUtsSocketHeaders {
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
  const rawExpiry = headers.get(UTS_SOCKET_EXPIRES_AT_HEADER);
  const expiresAt = rawExpiry === null ? undefined : parsePositiveInteger(rawExpiry);
  const kid = headers.get(UTS_SOCKET_KID_HEADER);
  const kidValid =
    !headers.has(UTS_SOCKET_KID_HEADER) || (kid !== null && kid.length > 0 && kid.length <= 255);
  if (
    sid === null ||
    !UTS_SOCKET_SID_PATTERN.test(sid) ||
    sub === null ||
    sub.length === 0 ||
    sub.length > 256 ||
    issuedAt === null ||
    (rawExpiry !== null && expiresAt === null) ||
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
      ...(expiresAt !== undefined && expiresAt !== null ? { expiresAt } : {}),
      ...(kid !== null ? { kid } : {}),
    },
  };
}

export type UtsSocketHeaderState =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | { kind: 'valid'; record: UtsSession };

/**
 * Reads the internal UTS socket headers requiring the grant expiry, as the event service's
 * sockets always carry one.
 */
export function utsSocketHeaderState(headers: Headers): UtsSocketHeaderState {
  const state = parseUtsSocketHeaders(headers);
  if (state.kind !== 'valid') return state;
  const expiresAt = state.record.expiresAt;
  if (expiresAt === undefined) return { kind: 'invalid' };
  return { kind: 'valid', record: { ...state.record, expiresAt } };
}

/** What one revocation recheck learned: a positive answer, or none. */
export type UtsSocketRevocationOutcome = 'live' | 'revoked' | 'unavailable';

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

/** Parses the liveness fields from an attachment value, or undefined when none are valid. */
export function parseUtsSocketLiveness(value: unknown): UtsSocketLivenessState | undefined {
  if (typeof value !== 'object' || value === null || !('utsSid' in value)) return undefined;
  return utsSocketLivenessSchema.safeParse(value).data;
}

/**
 * Reads the liveness fields out of an existing socket attachment, preserving unknown fields.
 * A malformed UTS attachment keeps its malformed sid so the caller fails closed on it.
 */
export function readUtsSocketLiveness(value: unknown): UtsSocketLivenessState {
  if (typeof value !== 'object' || value === null || !('utsSid' in value)) return {};
  const parsed = utsSocketLivenessSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const sid = (value as { utsSid?: unknown }).utsSid;
  return { utsSid: typeof sid === 'string' ? sid : 'invalid' };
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
    // Liveness was confirmed at `confirmedAt`, but a confirmation that itself crossed the
    // unchecked gap still closes retryably rather than reviving a stale socket.
    if (utsSocketUncheckedGap(state, confirmedAt)) {
      return {
        action: 'close',
        closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
        reason: 'Session revalidation required',
      };
    }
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

export function checkUtsSocketAttachment(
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

type UtsAttachmentSocket = WebSocket & {
  deserializeAttachment(): unknown;
  serializeAttachment(value: unknown): void;
};

const socketRechecks = new WeakMap<WebSocket, Promise<boolean>>();

export type RevalidateUtsSocketOptions = {
  force?: boolean;
  persist?: (patch: Pick<UtsSocketLivenessState, 'utsRevocationCheckedAt'>) => void;
  /** Drops any per-socket cached view of the attachment after a state change. */
  invalidate?: (socket: WebSocket) => void;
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
  const invalidate = () => options.invalidate?.(socket);
  const now = Date.now();
  if (utsSocketAuthorizationExpired(state, now)) {
    invalidate();
    close(1008, 'Session expired');
    return false;
  }
  if (utsSocketUncheckedGap(state, now)) {
    invalidate();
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
        invalidate();
        close(result.closeCode, result.reason);
        return false;
      }
      if (socket.readyState !== WebSocket.OPEN) {
        invalidate();
        return false;
      }
      const checkedAt = result.patch.utsRevocationCheckedAt;
      if (checkedAt === undefined) {
        invalidate();
        return true;
      }
      if (options.persist !== undefined) {
        options.persist({ utsRevocationCheckedAt: checkedAt });
        invalidate();
        return true;
      }
      const attachmentSocket = socket as UtsAttachmentSocket;
      const attachment: unknown = attachmentSocket.deserializeAttachment();
      if (typeof attachment === 'object' && attachment !== null) {
        attachmentSocket.serializeAttachment({ ...attachment, ...result.patch });
        invalidate();
      }
      return true;
    })
    .finally(() => socketRechecks.delete(socket));
  socketRechecks.set(socket, pending);
  return pending;
}
