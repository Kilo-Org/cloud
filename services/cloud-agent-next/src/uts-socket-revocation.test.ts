import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gateUtsSocketFrame,
  setUtsSocketHeaders,
  utsSocketRecordFromHeaders,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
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
    setUtsSocketHeaders(headers, record);
    headers.set('x-kilo-uts-issued-at', 'never');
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
