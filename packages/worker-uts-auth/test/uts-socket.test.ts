import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RecordCheckResult } from '@kilocode/verify';
import type { UserBearerEnv } from '../src/shared';
import {
  checkUtsSocketRevocation,
  invalidateUtsSocketLiveness,
  readUtsSocketLiveness,
  recheckUtsSockets,
  revalidateUtsSocket,
  utsSocketLiveness,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocket,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
  type UtsSocketRevocationGate,
} from '../src/uts-socket';

const record: UtsSocketRecord = {
  sub: 'user-1',
  sid: '123e4567-e89b-12d3-a456-426614174000',
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_003_600,
  kid: 'fixture-key',
};

const env: UserBearerEnv = { environment: 'production', feed: undefined };

describe('checkUtsSocketRevocation', () => {
  function makeGate() {
    return {
      checkSession: vi.fn(async (): Promise<RecordCheckResult> => ({ ok: true })),
      checkTokenRecord: vi.fn(async (): Promise<RecordCheckResult> => ({ ok: true })),
    } satisfies UtsSocketRevocationGate;
  }

  it('requires a refresh feed read for session checks', async () => {
    const gate = makeGate();
    const waitUntil = vi.fn();
    const sessionRecord = { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt };
    await expect(checkUtsSocketRevocation(gate, env, waitUntil, sessionRecord)).resolves.toBe(
      'live'
    );
    expect(gate.checkSession).toHaveBeenCalledWith(
      { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt },
      env,
      { waitUntil, feed: 'refresh' }
    );
    expect(gate.checkTokenRecord).not.toHaveBeenCalled();
  });

  it('requires a refresh feed read for token-record checks', async () => {
    const gate = makeGate();
    const waitUntil = vi.fn();
    await expect(checkUtsSocketRevocation(gate, env, waitUntil, record)).resolves.toBe('live');
    expect(gate.checkTokenRecord).toHaveBeenCalledWith(
      { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, kid: record.kid },
      env,
      waitUntil,
      'refresh'
    );
    expect(gate.checkSession).not.toHaveBeenCalled();
  });

  it('forwards optional org on session and token-record checks', async () => {
    const gate = makeGate();
    const waitUntil = vi.fn();
    const org = '11111111-1111-4111-8111-111111111111';
    await expect(checkUtsSocketRevocation(gate, env, waitUntil, { ...record, org })).resolves.toBe(
      'live'
    );
    expect(gate.checkTokenRecord).toHaveBeenCalledWith(
      { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, kid: record.kid, org },
      env,
      waitUntil,
      'refresh'
    );
    await expect(
      checkUtsSocketRevocation(gate, env, waitUntil, {
        sub: record.sub,
        sid: record.sid,
        issuedAt: record.issuedAt,
        org,
      })
    ).resolves.toBe('live');
    expect(gate.checkSession).toHaveBeenCalledWith(
      { sub: record.sub, sid: record.sid, issuedAt: record.issuedAt, org },
      env,
      { waitUntil, feed: 'refresh' }
    );
  });

  it('maps 401 to revoked and non-401 failures to unavailable', async () => {
    const gate = makeGate();
    gate.checkTokenRecord.mockResolvedValueOnce({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    await expect(checkUtsSocketRevocation(gate, env, vi.fn(), record)).resolves.toBe('revoked');
    gate.checkTokenRecord.mockResolvedValueOnce({
      ok: false,
      status: 503,
      reason: 'revocation_unavailable',
    });
    await expect(checkUtsSocketRevocation(gate, env, vi.fn(), record)).resolves.toBe('unavailable');
  });
});

function makeSocket(initialAttachment: unknown) {
  let attachment = initialAttachment;
  let readyState = 1;
  const deserializeAttachment = vi.fn(() => attachment);
  const serializeAttachment = vi.fn((next: unknown) => {
    attachment = next;
  });
  const close = vi.fn(() => {
    readyState = 3;
  });
  const socket = {
    get readyState() {
      return readyState;
    },
    set readyState(next: number) {
      readyState = next;
    },
    deserializeAttachment,
    serializeAttachment,
    close,
  } as unknown as UtsSocket;
  return { socket, deserializeAttachment, serializeAttachment, close };
}

describe('readUtsSocketLiveness cache', () => {
  const cachedAt = 50_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(cachedAt);
  });
  afterEach(() => vi.useRealTimers());

  it('reuses parsed liveness without deserializing again', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('treats non-UTS attachments as legacy and invalid UTS attachments fail-closed', () => {
    const nonUts = makeSocket({ other: true });
    expect(readUtsSocketLiveness(nonUts.socket)).toBeUndefined();
    expect(readUtsSocketLiveness(nonUts.socket)).toBeUndefined();
    expect(nonUts.deserializeAttachment).toHaveBeenCalledTimes(1);

    const invalid = makeSocket({ utsSid: 'not-a-uuid' });
    expect(readUtsSocketLiveness(invalid.socket)).toEqual({ utsSid: 'not-a-uuid' });
    expect(readUtsSocketLiveness(invalid.socket)).toEqual({ utsSid: 'not-a-uuid' });
    expect(invalid.deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('expires cached entries and re-reads after invalidation', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    vi.advanceTimersByTime(UTS_SOCKET_RECHECK_INTERVAL_MS - 1);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(2);
    invalidateUtsSocketLiveness(socket);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(3);
  });
});

describe('revalidateUtsSocket', () => {
  const now = 50_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  const dueState: UtsSocketLivenessState = {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    utsAuthorizedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
    utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
  };

  it('persists the post-check timestamp while preserving unknown attachment fields', async () => {
    const initial = { role: 'browser', other: true, ...dueState };
    const { socket, serializeAttachment } = makeSocket(initial);
    expect(readUtsSocketLiveness(socket)).toEqual(dueState);

    await expect(revalidateUtsSocket(socket, dueState, async () => 'live')).resolves.toBe(true);
    expect(serializeAttachment).toHaveBeenCalledWith({
      ...initial,
      utsRevocationCheckedAt: now,
    });
    expect(readUtsSocketLiveness(socket)).toEqual({
      ...dueState,
      utsRevocationCheckedAt: now,
    });
  });

  it('uses the persist callback when supplied and invalidates cached liveness', async () => {
    const initial = { other: true, ...dueState };
    const { socket, deserializeAttachment } = makeSocket(initial);
    expect(readUtsSocketLiveness(socket)).toEqual(dueState);
    const persist = vi.fn();
    await expect(
      revalidateUtsSocket(socket, dueState, async () => 'live', vi.fn(), { persist })
    ).resolves.toBe(true);
    expect(persist).toHaveBeenCalledWith({ utsRevocationCheckedAt: now });
    deserializeAttachment.mockClear();
    expect(readUtsSocketLiveness(socket)).toEqual(dueState);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('closes revoked sockets with 1008 and unavailable checks with 1013', async () => {
    const revoked = makeSocket(dueState);
    const onClose = vi.fn();
    await expect(
      revalidateUtsSocket(revoked.socket, dueState, async () => 'revoked', onClose)
    ).resolves.toBe(false);
    expect(onClose).toHaveBeenCalledWith(1008, 'Session revoked');

    const unavailable = makeSocket(dueState);
    const onCloseUnavailable = vi.fn();
    await expect(
      revalidateUtsSocket(
        unavailable.socket,
        dueState,
        async () => 'unavailable',
        onCloseUnavailable
      )
    ).resolves.toBe(false);
    expect(onCloseUnavailable).toHaveBeenCalledWith(
      UTS_SOCKET_RETRY_CLOSE_CODE,
      'Session check unavailable'
    );
  });

  it('skips the feed check for legacy or not-yet-due sockets', async () => {
    const check = vi.fn(async () => 'live' as const);
    const legacy = makeSocket({});
    await expect(revalidateUtsSocket(legacy.socket, {}, check)).resolves.toBe(true);
    const fresh = makeSocket({ ...dueState, utsRevocationCheckedAt: now });
    await expect(
      revalidateUtsSocket(fresh.socket, { ...dueState, utsRevocationCheckedAt: now }, check)
    ).resolves.toBe(true);
    expect(check).not.toHaveBeenCalled();
  });
});

describe('recheckUtsSockets', () => {
  it('revalidates only open sockets whose attachment carries UTS liveness', async () => {
    vi.useFakeTimers();
    const now = 50_000_000_000;
    vi.setSystemTime(now);
    try {
      const state: UtsSocketLivenessState = {
        utsSid: record.sid,
        utsSub: record.sub,
        utsIssuedAt: record.issuedAt,
        utsAuthorizedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
        utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
      };
      const utsSocket = makeSocket(state);
      const legacySocket = makeSocket({ other: true });
      const closedSocket = makeSocket(state);
      closedSocket.socket.readyState = 3;
      const check = vi.fn(async () => 'live' as const);
      await recheckUtsSockets([utsSocket.socket, legacySocket.socket, closedSocket.socket], check);
      expect(check).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes each revoked socket through its own socket', async () => {
    vi.useFakeTimers();
    const now = 50_000_000_000;
    vi.setSystemTime(now);
    try {
      const state: UtsSocketLivenessState = {
        utsSid: record.sid,
        utsSub: record.sub,
        utsIssuedAt: record.issuedAt,
        utsAuthorizedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
        utsRevocationCheckedAt: now - UTS_SOCKET_RECHECK_INTERVAL_MS,
      };
      const first = makeSocket(state);
      const second = makeSocket(state);
      await recheckUtsSockets([first.socket, second.socket], async () => 'revoked');
      expect(first.close).toHaveBeenCalledWith(1008, 'Session revoked');
      expect(second.close).toHaveBeenCalledWith(1008, 'Session revoked');
    } finally {
      vi.useRealTimers();
    }
  });
});
