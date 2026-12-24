import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  gateUtsSocketFrame,
  nextUtsLivenessAlarm,
  nextUtsSocketAlarm,
  readUtsSocketLiveness,
  setUtsSocketHeaders,
  utsSocketAuthorizationExpired,
  utsSocketHeaderState,
  utsSocketLiveness,
  utsSocketLivenessSchema,
  utsSocketRecordFromHeaders,
  utsSocketRecheckDue,
  utsSocketUncheckedGap,
  UTS_SOCKET_AUTHORIZATION_DEADLINE_MS,
  UTS_SOCKET_MAX_UNCHECKED_MS,
  UTS_SOCKET_RECHECK_INTERVAL_MS,
  UTS_SOCKET_RETRY_CLOSE_CODE,
  type UtsSocketLivenessState,
  type UtsSocketRecord,
} from './uts-socket';

const record: UtsSocketRecord = {
  sub: 'user-1',
  sid: '123e4567-e89b-12d3-a456-426614174000',
  issuedAt: 1_700_000_000,
  expiresAt: 1_700_003_600,
  kid: 'fixture-key',
};

describe('UTS socket headers', () => {
  it('round-trips the redeemed grant record', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'valid', record });
    expect(utsSocketRecordFromHeaders(headers)).toEqual(record);
  });

  it('round-trips optional org on headers and socket liveness state', () => {
    const orgRecord: UtsSocketRecord = {
      ...record,
      org: '11111111-1111-4111-8111-111111111111',
    };
    const headers = new Headers();
    setUtsSocketHeaders(headers, orgRecord);
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'valid', record: orgRecord });
    expect(utsSocketLiveness(orgRecord)).toMatchObject({ utsOrg: orgRecord.org });
  });

  it('treats an upgrade without any UTS header as legacy', () => {
    expect(utsSocketHeaderState(new Headers())).toEqual({ kind: 'none' });
    expect(utsSocketRecordFromHeaders(new Headers())).toBeNull();
  });

  it('accepts an encoded record without the optional source expiry', () => {
    const withoutExpiry: UtsSocketRecord = {
      sub: record.sub,
      sid: record.sid,
      issuedAt: record.issuedAt,
    };
    const headers = new Headers();
    setUtsSocketHeaders(headers, withoutExpiry);
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'valid', record: withoutExpiry });
  });

  it('accepts UUID-shaped sids regardless of case', () => {
    const headers = new Headers();
    setUtsSocketHeaders(headers, { ...record, sid: record.sid.toUpperCase() });
    expect(utsSocketHeaderState(headers).kind).toBe('valid');
  });

  function headersFor(patch: Record<string, string | null>): Headers {
    const headers = new Headers();
    setUtsSocketHeaders(headers, record);
    for (const [name, value] of Object.entries(patch)) {
      if (value === null) headers.delete(name);
      else headers.set(name, value);
    }
    return headers;
  }

  const invalidHeaders: [string, Headers][] = [
    ['partial', new Headers({ 'x-kilo-uts-sub': record.sub })],
    ['missing sid', headersFor({ 'x-kilo-uts-sid': null })],
    ['bad sid', headersFor({ 'x-kilo-uts-sid': 'not-a-uuid' })],
    ['empty sub', headersFor({ 'x-kilo-uts-sub': '' })],
    ['oversized sub', headersFor({ 'x-kilo-uts-sub': 'a'.repeat(257) })],
    ['noncanonical issued-at', headersFor({ 'x-kilo-uts-issued-at': '01700000000' })],
    ['fractional issued-at', headersFor({ 'x-kilo-uts-issued-at': '1.5' })],
    ['zero issued-at', headersFor({ 'x-kilo-uts-issued-at': '0' })],
    [
      'unsafe issued-at',
      headersFor({ 'x-kilo-uts-issued-at': String(Number.MAX_SAFE_INTEGER + 1) }),
    ],
    ['bad expires-at', headersFor({ 'x-kilo-uts-expires-at': '0' })],
    ['empty kid', headersFor({ 'x-kilo-uts-kid': '' })],
    ['oversized kid', headersFor({ 'x-kilo-uts-kid': 'k'.repeat(256) })],
  ];
  it.each(invalidHeaders)('rejects %s fail-closed as invalid', (_name, headers) => {
    expect(utsSocketHeaderState(headers)).toEqual({ kind: 'invalid' });
    expect(utsSocketRecordFromHeaders(headers)).toBeNull();
  });

  it('strips an untrusted key marker from a legacy upgrade', () => {
    const headers = new Headers({ 'x-kilo-uts-kid': 'untrusted' });
    setUtsSocketHeaders(headers);
    expect([...headers.keys()]).toEqual([]);
  });
});

describe('UTS socket liveness state', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => vi.useRealTimers());

  it('derives liveness from a record with only the persisted fields', () => {
    expect(utsSocketLiveness(record)).toEqual({
      utsSid: record.sid,
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsExpiresAt: record.expiresAt,
      utsKid: record.kid,
      utsAuthorizedAt: 1_000_000,
      utsRevocationCheckedAt: 1_000_000,
    });
    expect(utsSocketLiveness(null)).toEqual({});
  });

  it('reads existing stored attachments with optional fields and UUID-shaped sids', () => {
    const stored = {
      other: 'preserved-by-caller',
      utsSid: record.sid.toUpperCase(),
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: 900_000,
    };
    expect(readUtsSocketLiveness(stored)).toEqual({
      utsSid: record.sid.toUpperCase(),
      utsSub: record.sub,
      utsIssuedAt: record.issuedAt,
      utsAuthorizedAt: 900_000,
    });
    expect(utsSocketLivenessSchema.safeParse(stored).success).toBe(true);
    expect(readUtsSocketLiveness({ other: true })).toEqual({});
  });

  it('returns a fail-closed state for an invalid UTS attachment', () => {
    const state = readUtsSocketLiveness({ utsSid: 'not-a-uuid', utsAuthorizedAt: 1_000_000 });
    expect(state).toEqual({ utsSid: 'not-a-uuid' });
    expect(utsSocketAuthorizationExpired(state, 1_000_000)).toBe(true);
  });
});

describe('UTS socket math', () => {
  const base: UtsSocketLivenessState = {
    utsSid: record.sid,
    utsSub: record.sub,
    utsIssuedAt: record.issuedAt,
    utsAuthorizedAt: 1_000_000,
    utsRevocationCheckedAt: 1_000_000,
  };

  it('bounds authorization by both the 12h cap and the signed expiry', () => {
    expect(
      utsSocketAuthorizationExpired(base, 1_000_000 + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS - 1)
    ).toBe(false);
    expect(
      utsSocketAuthorizationExpired(base, 1_000_000 + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS)
    ).toBe(true);
    expect(utsSocketAuthorizationExpired({ ...base, utsExpiresAt: 1000 }, 1_000_000)).toBe(true);
    expect(
      utsSocketAuthorizationExpired(
        { utsSid: record.sid, utsIssuedAt: record.issuedAt },
        record.issuedAt * 1000 + UTS_SOCKET_AUTHORIZATION_DEADLINE_MS - 1
      )
    ).toBe(false);
  });

  it('flags unchecked gaps and recheck due timestamps', () => {
    const now = 1_000_000 + UTS_SOCKET_MAX_UNCHECKED_MS;
    expect(utsSocketUncheckedGap(base, now)).toBe(false);
    expect(utsSocketUncheckedGap(base, now + 1)).toBe(true);
    expect(utsSocketRecheckDue(base, 1_000_000 + UTS_SOCKET_RECHECK_INTERVAL_MS - 1)).toBe(false);
    expect(utsSocketRecheckDue(base, 1_000_000 + UTS_SOCKET_RECHECK_INTERVAL_MS)).toBe(true);
  });

  it('computes the earliest alarm across sockets', () => {
    const due = base.utsRevocationCheckedAt! + UTS_SOCKET_RECHECK_INTERVAL_MS;
    expect(nextUtsLivenessAlarm(base)).toBe(due);
    expect(nextUtsSocketAlarm([{}, base])).toBe(due);
    expect(nextUtsSocketAlarm([{}])).toBeNull();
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

  it('allows legacy sockets without a check', async () => {
    const check = vi.fn(async () => 'live' as const);
    await expect(gateUtsSocketFrame({}, check, 1_000_000)).resolves.toEqual({
      action: 'allow',
      patch: {},
    });
    expect(check).not.toHaveBeenCalled();
  });

  it('records the post-check confirmation time on a live result', async () => {
    const feed = Promise.withResolvers<'live'>();
    const pending = gateUtsSocketFrame(state, () => feed.promise, 1_000_000);
    vi.setSystemTime(1_005_000);
    feed.resolve('live');
    await expect(pending).resolves.toEqual({
      action: 'allow',
      patch: { utsRevocationCheckedAt: 1_005_000 },
    });
  });

  it('closes expired grants and unchecked gaps occurring while awaiting the check', async () => {
    const expired = Promise.withResolvers<'live'>();
    const expiredPending = gateUtsSocketFrame(
      { ...state, utsExpiresAt: 1001 },
      () => expired.promise,
      1_000_000
    );
    vi.setSystemTime(1_001_000);
    expired.resolve('live');
    await expect(expiredPending).resolves.toMatchObject({
      action: 'close',
      closeCode: 1008,
      reason: 'Session expired',
    });

    const gapped = Promise.withResolvers<'live'>();
    const gappedPending = gateUtsSocketFrame(state, () => gapped.promise, 1_000_000);
    vi.setSystemTime(1_000_000 + UTS_SOCKET_MAX_UNCHECKED_MS + 1);
    gapped.resolve('live');
    await expect(gappedPending).resolves.toEqual({
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    });
  });

  it('closes revoked grants with 1008 and unavailable checks with 1013', async () => {
    await expect(gateUtsSocketFrame(state, async () => 'revoked', 1_000_000)).resolves.toEqual({
      action: 'close',
      closeCode: 1008,
      reason: 'Session revoked',
    });
    await expect(gateUtsSocketFrame(state, async () => 'unavailable', 1_000_000)).resolves.toEqual({
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session check unavailable',
    });
  });

  it('rejects a frame past the max unchecked gap before calling the feed', async () => {
    const check = vi.fn(async () => 'live' as const);
    const now = 1_000_000 + UTS_SOCKET_MAX_UNCHECKED_MS + 1;
    await expect(
      gateUtsSocketFrame({ ...state, utsRevocationCheckedAt: 1_000_000 }, check, now)
    ).resolves.toEqual({
      action: 'close',
      closeCode: UTS_SOCKET_RETRY_CLOSE_CODE,
      reason: 'Session revalidation required',
    });
    expect(check).not.toHaveBeenCalled();
  });
});
