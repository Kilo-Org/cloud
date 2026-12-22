import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gateUtsSocketFrame,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecordFromHeaders,
  utsSocketRecordFromLiveness,
  utsSocketUncheckedGap,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from './uts-socket-liveness';

const record: UtsSocketRecord = {
  sub: 'user-1',
  sid: '123e4567-e89b-12d3-a456-426614174000',
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_003_600,
  kid: 'fixture-key',
};

describe('UTS socket header and schema contract', () => {
  it('round-trips the internal UTS headers', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    expect(utsSocketRecordFromHeaders(headers)).toEqual(record);
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'valid', record });
  });

  it('strips every internal UTS header from a legacy upgrade', () => {
    const headers = new Headers({
      'x-kilo-uts-sid': record.sid,
      'x-kilo-uts-sub': record.sub,
      'x-kilo-uts-issued-at': String(record.issuedAt),
      'x-kilo-uts-expires-at': String(record.expiresAt),
      'x-kilo-uts-kid': 'untrusted',
    });
    setUtsSocketHeaders(headers);
    expect([...headers.keys()]).toEqual([]);
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'none' });
  });

  it('refuses a malformed sid or partial header set', () => {
    const headers = new Headers({ 'x-kilo-uts-sid': 'not-a-uuid' });
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'invalid' });
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();

    const partial = new Headers();
    setUtsSocketHeaders(partial, record);
    partial.delete('x-kilo-uts-expires-at');
    expect(utsSocketHeaderState(partial)).toEqual({ kind: 'invalid' });
    expect(utsSocketRecordFromHeaders(partial)).toEqual({
      sub: record.sub,
      sid: record.sid,
      issuedAt: record.issuedAt,
      kid: record.kid,
    });
  });

  it('uses the same UUID rule for persisted liveness and record parsing', () => {
    expect(utsSocketLivenessSchema.safeParse(utsSocketLiveness(record)).success).toBe(true);
    expect(utsSocketLivenessSchema.safeParse({ utsSid: 'not-a-uuid' }).success).toBe(false);
    expect(
      utsSocketRecordFromHeaders(
        new Headers({
          'x-kilo-uts-sid': 'not-a-uuid',
          'x-kilo-uts-sub': record.sub,
          'x-kilo-uts-issued-at': String(record.issuedAt),
        })
      )
    ).toBeNull();
  });

  it('derives a socket record from liveness only when the required fields exist', () => {
    expect(utsSocketRecordFromLiveness(utsSocketLiveness(record))).toEqual(record);
    expect(utsSocketRecordFromLiveness({ utsSid: record.sid })).toBeNull();
  });
});

describe('gateUtsSocketFrame shared timing contract', () => {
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
    utsRevocationCheckedAt: 1_000_000 - UTS_SOCKET_RECHECK_INTERVAL_MS,
  };

  it('records the confirmation time of a slow live recheck, not its request start', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame(state, () => feed.promise, 1_000_000);
    vi.setSystemTime(1_010_000);
    feed.resolve('live');
    await expect(pending).resolves.toEqual({
      action: 'allow',
      patch: { utsRevocationCheckedAt: 1_010_000 },
    });
  });

  it('does not allow a frame when a slow check crosses the unchecked-gap bound', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame(state, () => feed.promise, 1_000_000);
    vi.setSystemTime(state.utsRevocationCheckedAt! + UTS_SOCKET_MAX_UNCHECKED_MS + 1);
    feed.resolve('live');
    await expect(pending).resolves.toMatchObject({
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    });
  });

  it('does not allow a frame when a slow check crosses the authorization expiry', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame({ ...state, utsExpiresAt: 1_001 }, () => feed.promise);
    vi.setSystemTime(1_001_000);
    feed.resolve('live');
    await expect(pending).resolves.toMatchObject({
      action: 'close',
      closeCode: 1008,
      reason: 'Session expired',
    });
  });

  it('closes revoked and unavailable checks with their distinct codes', async () => {
    await expect(
      gateUtsSocketFrame(state, async () => 'revoked', 1_000_000)
    ).resolves.toMatchObject({ action: 'close', closeCode: 1008, reason: 'Session revoked' });
    await expect(
      gateUtsSocketFrame(state, async () => 'unavailable', 1_000_000)
    ).resolves.toMatchObject({
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session check unavailable',
    });
  });

  it('keeps expiry and unchecked-gap helpers consistent with the gate bounds', () => {
    expect(utsSocketAuthorizationExpired({ ...state, utsExpiresAt: 1_000 }, 1_000_000)).toBe(true);
    expect(utsSocketUncheckedGap(state, 1_000_000)).toBe(false);
    expect(
      utsSocketUncheckedGap(state, state.utsRevocationCheckedAt! + UTS_SOCKET_MAX_UNCHECKED_MS + 1)
    ).toBe(true);
  });
});
