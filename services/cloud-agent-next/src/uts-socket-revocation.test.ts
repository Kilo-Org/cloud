import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeWebSocketQuietly } from './shared/websocket-close.js';
import {
  gateUtsSocketFrame,
  invalidateUtsSocketLiveness,
  readUtsSocketLiveness,
  revalidateUtsSocket,
  setUtsSocketHeaders,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketRecordFromHeaders,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from './uts-socket-revocation.js';

const record: UtsSocketRecord = {
  sub: 'user-1',
  sid: 'abcdefab-0000-4000-8000-000000000001',
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_003_600,
  kid: 'fixture-key',
};

describe('UTS socket headers', () => {
  it('round-trips the redeemed grant record', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    expect(utsSocketRecordFromHeaders(headers)).toEqual(record);
  });

  it('returns null for a legacy upgrade without UTS headers', () => {
    expect(utsSocketRecordFromHeaders(new Headers())).toBeNull();
  });

  it('returns null for a malformed sid or issued-at', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    headers.set('x-kilo-uts-sid', 'not-a-uuid');
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'invalid' });
    setUtsSocketHeaders(headers, record);
    headers.set('x-kilo-uts-issued-at', 'never');
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'invalid' });
  });

  it('rejects a partial UTS header set instead of treating it as legacy', () => {
    const headers = new Headers({ 'x-kilo-uts-sub': record.sub });
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'invalid' });
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
  });

  it('strips an untrusted key marker from a legacy upgrade', () => {
    const headers = new Headers({ 'x-kilo-uts-kid': 'untrusted' });
    setUtsSocketHeaders(headers);
    expect(headers.has('x-kilo-uts-kid')).toBe(false);
  });
});

describe('gateUtsSocketFrame', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  const state: UtsSocketLivenessState = {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    utsAuthorizedAt: 1_000_000,
    utsRevocationCheckedAt: 960_000,
  };

  it('allows the frame after a live recheck', async () => {
    const gate = await gateUtsSocketFrame(state, async () => 'live', 1_000_000);
    expect(gate).toEqual({ action: 'allow', patch: { utsRevocationCheckedAt: 1_000_000 } });
  });

  it('reconnects after 21 minutes without a check even when the feed would answer live', async () => {
    const now = 2_000_000;
    const check = vi.fn(async () => 'live' as const);
    await expect(
      gateUtsSocketFrame({ ...state, utsRevocationCheckedAt: now - 21 * 60_000 }, check, now)
    ).resolves.toMatchObject({
      action: 'close',
      closeCode: 1013,
      reason: 'Session revalidation required',
    });
    expect(check).not.toHaveBeenCalled();
  });

  it('closes when the grant expires while awaiting a live feed check', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame({ ...state, utsExpiresAt: 1001 }, () => feed.promise);
    vi.setSystemTime(1_001_000);
    feed.resolve('live');
    await expect(pending).resolves.toMatchObject({ action: 'close', reason: 'Session expired' });
  });

  it('does not revive a socket if the retained feed window is lost during the recheck', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame(state, () => feed.promise);
    vi.setSystemTime(1_000_000 + 5 * 60_000);
    feed.resolve('live');
    await expect(pending).resolves.toMatchObject({
      action: 'close',
      closeCode: 1013,
      reason: 'Session revalidation required',
    });
  });

  it('closes with a retryable code when the feed is unavailable', async () => {
    const gate = await gateUtsSocketFrame(state, async () => 'unavailable', 1_000_000);
    expect(gate).toMatchObject({ action: 'close', closeCode: UTS_SOCKET_RETRY_CLOSE_CODE });
  });

  it('closes as an auth failure when revoked', async () => {
    const gate = await gateUtsSocketFrame(state, async () => 'revoked', 1_000_000);
    expect(gate).toMatchObject({ action: 'close', closeCode: 1008, reason: 'Session revoked' });
  });

  it('expires an older attachment from issuance even after a recent revocation recheck', async () => {
    const now = record.issuedAt * 1000 + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS;
    const gate = await gateUtsSocketFrame(
      { ...state, utsAuthorizedAt: undefined, utsRevocationCheckedAt: now - 1 },
      async () => 'live',
      now
    );
    expect(gate).toMatchObject({ action: 'close', reason: 'Session expired' });
  });

  it('closes at the signed grant expiry even when the socket cap has not elapsed', async () => {
    const gate = await gateUtsSocketFrame(
      { ...state, utsExpiresAt: 1000 },
      async () => 'live',
      1_000_000
    );
    expect(gate).toMatchObject({ action: 'close', reason: 'Session expired' });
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
  } as unknown as WebSocket;
  return { socket, deserializeAttachment, serializeAttachment, close };
}

describe('readUtsSocketLiveness cache', () => {
  const cachedAt = 50_000_000_000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(cachedAt);
  });
  afterEach(() => vi.useRealTimers());

  it('reuses parsed liveness without deserializing the attachment again', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('caches non-UTS as legacy and invalid UTS attachments as fail-closed state', () => {
    const nonUts = makeSocket({ other: true });
    expect(readUtsSocketLiveness(nonUts.socket)).toBeUndefined();
    expect(readUtsSocketLiveness(nonUts.socket)).toBeUndefined();
    expect(nonUts.deserializeAttachment).toHaveBeenCalledTimes(1);

    const invalid = makeSocket({ utsSid: 'not-a-uuid' });
    expect(readUtsSocketLiveness(invalid.socket)).toEqual({ utsSid: 'not-a-uuid' });
    expect(readUtsSocketLiveness(invalid.socket)).toEqual({ utsSid: 'not-a-uuid' });
    expect(invalid.deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('expires entries at the recheck interval and if the clock moves backwards', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    vi.advanceTimersByTime(UTS_SOCKET_RECHECK_INTERVAL_MS - 1);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(2);

    vi.setSystemTime(cachedAt + UTS_SOCKET_RECHECK_INTERVAL_MS - 1);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(3);
  });

  it('re-reads after explicit invalidation', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    invalidateUtsSocketLiveness(socket);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(2);
  });

  it('does not serve or re-cache liveness once a socket closes', () => {
    const state = utsSocketLiveness(record);
    const { socket, deserializeAttachment, close } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    closeWebSocketQuietly(socket, 1000, 'done');
    expect(close).toHaveBeenCalledWith(1000, 'done');
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(3);
  });

  it('invalidates the cache when revalidateUtsSocket persists a live check', async () => {
    const baseAt = cachedAt - UTS_SOCKET_RECHECK_INTERVAL_MS;
    const state: UtsSocketLivenessState = {
      utsSid: record.sid,
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: baseAt,
      utsRevocationCheckedAt: baseAt,
    };
    const { socket, deserializeAttachment, serializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toMatchObject({ utsRevocationCheckedAt: baseAt });
    await expect(revalidateUtsSocket(socket, state, async () => 'live')).resolves.toBe(true);
    expect(serializeAttachment).toHaveBeenCalledWith({
      ...state,
      utsRevocationCheckedAt: cachedAt,
    });

    deserializeAttachment.mockClear();
    expect(readUtsSocketLiveness(socket)).toMatchObject({ utsRevocationCheckedAt: cachedAt });
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cache when revalidateUtsSocket closes an expired socket', async () => {
    const state: UtsSocketLivenessState = {
      utsSid: record.sid,
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: cachedAt - UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
      utsRevocationCheckedAt: cachedAt - 1000,
    };
    const { socket, deserializeAttachment, close } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    await expect(revalidateUtsSocket(socket, state, async () => 'live', close)).resolves.toBe(
      false
    );
    expect(close).toHaveBeenCalledWith(1008, 'Session expired');

    deserializeAttachment.mockClear();
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cache when a recheck closes the socket as revoked', async () => {
    const baseAt = cachedAt - UTS_SOCKET_RECHECK_INTERVAL_MS;
    const state: UtsSocketLivenessState = {
      utsSid: record.sid,
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: baseAt,
      utsRevocationCheckedAt: baseAt,
    };
    const { socket, deserializeAttachment, close } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    await expect(revalidateUtsSocket(socket, state, async () => 'revoked', close)).resolves.toBe(
      false
    );
    expect(close).toHaveBeenCalledWith(1008, 'Session revoked');

    deserializeAttachment.mockClear();
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });

  it('invalidates the cache when the socket is no longer open after a live check', async () => {
    const baseAt = cachedAt - UTS_SOCKET_RECHECK_INTERVAL_MS;
    const state: UtsSocketLivenessState = {
      utsSid: record.sid,
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: baseAt,
      utsRevocationCheckedAt: baseAt,
    };
    const { socket, deserializeAttachment } = makeSocket(state);

    expect(readUtsSocketLiveness(socket)).toEqual(state);
    (socket as unknown as { readyState: number }).readyState = 3;
    await expect(revalidateUtsSocket(socket, state, async () => 'live')).resolves.toBe(false);

    deserializeAttachment.mockClear();
    expect(readUtsSocketLiveness(socket)).toEqual(state);
    expect(deserializeAttachment).toHaveBeenCalledTimes(1);
  });
});
