import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FEED_MAX_HEAD_AGE_MS,
  FEED_RETRY_MS,
  FEED_WAIT_AFTER_MS,
  createVerifier,
  type BrowserSessionRecord,
  type RecordCheckResult,
  type UtsTokenRecord,
} from '../src/index';
import {
  AUDIENCE,
  RESOURCE_METADATA,
  STS_ISSUER,
  UTS_FEED_KID,
  emptyList,
  fakeJwks,
  harness,
  nowSeconds,
  type Harness,
} from './helpers';

// The narrow record checks (coordination p2 final, browser session and Pages capability): one
// table row per rule, then the fail-closed cases.

const SUB = 'user-1';
const SID = '0b6f2c1e-3d4a-4f5b-8c6d-7e8f9a0b1c2d';
const OTHER_SID = '1c7a3d2f-4e5b-4a6c-9d7e-8f9a0b1c2d3e';

type Method = {
  name: 'checkBrowserSession' | 'checkUtsTokenRecord';
  invalid: 'invalid_session_record' | 'invalid_record';
  /** A valid record for this method, issued 10 s ago. */
  record: (h: Harness) => Record<string, unknown>;
  check: (h: Harness, record: Record<string, unknown>) => Promise<RecordCheckResult>;
};

// Test inputs reach the methods with their wrong types on purpose: the methods validate at runtime.
const browser: Method = {
  name: 'checkBrowserSession',
  invalid: 'invalid_session_record',
  record: () => ({ sub: SUB, sid: SID, issuedAt: nowSeconds() - 10 }),
  check: (h, record) =>
    h.verifier.checkBrowserSession(record as unknown as BrowserSessionRecord, h.ctx),
};

const utsToken: Method = {
  name: 'checkUtsTokenRecord',
  invalid: 'invalid_record',
  record: h => ({ sub: SUB, sid: SID, issuedAt: nowSeconds() - 10, kid: h.uts.kid }),
  check: (h, record) => h.verifier.checkUtsTokenRecord(record as unknown as UtsTokenRecord, h.ctx),
};

type Expected = 'ok' | 'invalid' | 'revoked_session' | 'account_blocked' | 'revoked_key';

type Case = {
  name: string;
  /** Changes to the method's valid record; `undefined` removes the field. */
  change?: (record: Record<string, unknown>, h: Harness) => Record<string, unknown>;
  setup?: (h: Harness, record: Record<string, unknown>) => void;
  expected: Expected;
};

let h: Harness;
beforeEach(async () => {
  h = await harness();
});

function table(method: Method, cases: Case[]): void {
  it.each(cases.map(c => [c.name, c] as const))('%s', async (_name, c) => {
    const base = method.record(h);
    const record = c.change === undefined ? base : { ...base, ...c.change(base, h) };
    for (const [key, value] of Object.entries(record)) {
      if (value === undefined) delete record[key];
    }
    c.setup?.(h, record);
    const result = await method.check(h, record);
    switch (c.expected) {
      case 'ok':
        // Exactly this: a record check grants nothing.
        expect(result).toEqual({ ok: true });
        return;
      case 'invalid':
        expect(result).toEqual({ ok: false, status: 401, reason: method.invalid });
        // Malformed input touches neither the key set nor the feed.
        expect(h.utsJwks.calls).toBe(0);
        expect(h.feed.calls).toBe(0);
        return;
      default:
        expect(result).toEqual({ ok: false, status: 401, reason: c.expected });
    }
  });
}

const list = (h: Harness, change: Partial<Harness['feed']['list']>): void => {
  h.feed.list = { ...emptyList(), ...change };
};

const sessionRule: Case[] = [
  { name: 'a live session is accepted', expected: 'ok' },
  {
    name: 'a sid in revoked_sids is revoked',
    setup: h => list(h, { revokedSids: new Set([SID]) }),
    expected: 'revoked_session',
  },
  {
    name: 'another sid in revoked_sids does not count',
    setup: h => list(h, { revokedSids: new Set([OTHER_SID]) }),
    expected: 'ok',
  },
  {
    name: 'revoked_before equal to issuedAt revokes',
    setup: (h, r) => list(h, { revokedBefore: new Map([[SUB, Number(r.issuedAt)]]) }),
    expected: 'revoked_session',
  },
  {
    name: 'revoked_before after issuedAt revokes',
    setup: (h, r) => list(h, { revokedBefore: new Map([[SUB, Number(r.issuedAt) + 1]]) }),
    expected: 'revoked_session',
  },
  {
    name: 'revoked_before before issuedAt does not revoke',
    setup: (h, r) => list(h, { revokedBefore: new Map([[SUB, Number(r.issuedAt) - 1]]) }),
    expected: 'ok',
  },
  {
    name: "another subject's revoked_before does not count",
    setup: (h, r) => list(h, { revokedBefore: new Map([['user-2', Number(r.issuedAt) + 1]]) }),
    expected: 'ok',
  },
  {
    name: 'a blocked account is refused',
    setup: h => list(h, { blockedAccounts: new Set([SUB]) }),
    expected: 'account_blocked',
  },
  {
    name: 'another blocked account does not count',
    setup: h => list(h, { blockedAccounts: new Set(['user-2']) }),
    expected: 'ok',
  },
  {
    name: 'a revoked session of a blocked account answers revoked_session',
    setup: h => list(h, { revokedSids: new Set([SID]), blockedAccounts: new Set([SUB]) }),
    expected: 'revoked_session',
  },
];

const validation: Case[] = [
  {
    name: 'a 255-character sub is accepted',
    change: () => ({ sub: 'a'.repeat(255) }),
    expected: 'ok',
  },
  { name: 'an empty sub is refused', change: () => ({ sub: '' }), expected: 'invalid' },
  {
    name: 'a 256-character sub is refused',
    change: () => ({ sub: 'a'.repeat(256) }),
    expected: 'invalid',
  },
  {
    name: 'a sub that is not a string is refused',
    change: () => ({ sub: 7 }),
    expected: 'invalid',
  },
  { name: 'a missing sub is refused', change: () => ({ sub: undefined }), expected: 'invalid' },
  {
    name: 'an uppercase UUID sid is refused',
    change: () => ({ sid: SID.toUpperCase() }),
    expected: 'invalid',
  },
  {
    name: 'a sid that is not a UUID is refused',
    change: () => ({ sid: 'grant-1' }),
    expected: 'invalid',
  },
  {
    name: 'a braced UUID sid is refused',
    change: () => ({ sid: `{${SID}}` }),
    expected: 'invalid',
  },
  { name: 'a missing sid is refused', change: () => ({ sid: undefined }), expected: 'invalid' },
  { name: 'issuedAt 0 is refused', change: () => ({ issuedAt: 0 }), expected: 'invalid' },
  { name: 'a negative issuedAt is refused', change: () => ({ issuedAt: -1 }), expected: 'invalid' },
  {
    name: 'a fractional issuedAt is refused',
    change: () => ({ issuedAt: nowSeconds() - 0.5 }),
    expected: 'invalid',
  },
  {
    name: 'a NaN issuedAt is refused',
    change: () => ({ issuedAt: Number.NaN }),
    expected: 'invalid',
  },
  {
    name: 'an infinite issuedAt is refused',
    change: () => ({ issuedAt: Number.POSITIVE_INFINITY }),
    expected: 'invalid',
  },
  {
    name: 'an issuedAt in milliseconds is refused',
    change: () => ({ issuedAt: Date.now() }),
    expected: 'invalid',
  },
  {
    name: 'an issuedAt that is a string is refused',
    change: () => ({ issuedAt: String(nowSeconds()) }),
    expected: 'invalid',
  },
  {
    name: 'a missing issuedAt is refused',
    change: () => ({ issuedAt: undefined }),
    expected: 'invalid',
  },
  {
    name: 'an issuedAt 60 s in the future is accepted',
    change: () => ({ issuedAt: nowSeconds() + 60 }),
    expected: 'ok',
  },
  {
    name: 'an issuedAt 61 s in the future is refused',
    change: () => ({ issuedAt: nowSeconds() + 61 }),
    expected: 'invalid',
  },
];

describe('checkBrowserSession', () => {
  describe('the session rule', () => table(browser, sessionRule));
  describe('validation', () => table(browser, validation));
  describe('no kid', () =>
    table(browser, [
      {
        name: 'a revoked key does not refuse a session record, which names none',
        setup: h => list(h, { revokedKids: new Set([h.uts.kid]) }),
        expected: 'ok',
      },
    ]));

  it('finds revocation at a required refresh even while the old list is warm', async () => {
    const record = { sub: SUB, sid: SID, issuedAt: nowSeconds() - 10 };
    h.feed.headIssuedAt = Date.now() - 2_000;
    await expect(h.verifier.checkBrowserSession(record, h.ctx)).resolves.toEqual({ ok: true });
    h.feed.headIssuedAt = Date.now();
    list(h, { revokedSids: new Set([SID]) });

    await expect(
      h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'refresh' })
    ).resolves.toEqual({ ok: false, status: 401, reason: 'revoked_session' });
  });

  it('reports the signed head time when a refresh returns the same head', async () => {
    const record = { sub: SUB, sid: SID, issuedAt: nowSeconds() - 10 };
    const headAt = (nowSeconds() - 2) * 1000;
    h.feed.headIssuedAt = headAt;
    await expect(h.verifier.checkBrowserSession(record, h.ctx)).resolves.toEqual({ ok: true });

    await expect(
      h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'refresh' })
    ).resolves.toEqual({ ok: true, feedHeadAt: headAt });
  });

  it('does not use a warm list when the required refresh fails', async () => {
    const record = { sub: SUB, sid: SID, issuedAt: nowSeconds() - 10 };
    await expect(h.verifier.checkBrowserSession(record, h.ctx)).resolves.toEqual({ ok: true });
    h.feed.mode = 'fail';

    await expect(
      h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'refresh' })
    ).resolves.toMatchObject({ ok: false, status: 503, reason: 'revocation_unavailable' });
  });

  it('preserves a held revocation when a required refresh fails', async () => {
    const record = { sub: SUB, sid: SID, issuedAt: nowSeconds() - 10 };
    list(h, { revokedSids: new Set([SID]) });
    await expect(
      h.verifier.checkBrowserSession({ ...record, sid: OTHER_SID }, h.ctx)
    ).resolves.toEqual({ ok: true });
    h.feed.mode = 'fail';

    await expect(
      h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'refresh' })
    ).resolves.toEqual({ ok: false, status: 401, reason: 'revoked_session' });
  });
});

describe('checkUtsPatRecord', () => {
  const patRecord = { sub: SUB, patId: 'pat-1' };

  it.each([
    ['an empty patId', { ...patRecord, patId: '' }],
    ['an empty sub', { ...patRecord, sub: '' }],
    ['an oversized patId', { ...patRecord, patId: 'x'.repeat(256) }],
    ['a missing sub', { patId: 'pat-1' }],
    ['a non-string patId', { ...patRecord, patId: 42 }],
  ])('refuses %s without touching the feed', async (_name, record) => {
    await expect(
      h.verifier.checkUtsPatRecord(record as { sub: string; patId: string }, h.ctx)
    ).resolves.toEqual({ ok: false, status: 401, reason: 'invalid_record' });
    expect(h.feed.calls).toBe(0);
  });

  it('accepts a live PAT and refuses a revoked one or a blocked account', async () => {
    h.feed.headIssuedAt = Date.now() - 4_000;
    await expect(h.verifier.checkUtsPatRecord(patRecord, h.ctx)).resolves.toEqual({ ok: true });
    h.feed.headIssuedAt = Date.now() - 2_000;
    list(h, { revokedPatIds: new Set(['pat-1']) });
    await expect(
      h.verifier.checkUtsPatRecord(patRecord, { ...h.ctx, feed: 'refresh' })
    ).resolves.toEqual({ ok: false, status: 401, reason: 'revoked_pat' });
    h.feed.headIssuedAt = Date.now();
    list(h, { blockedAccounts: new Set([SUB]) });
    await expect(
      h.verifier.checkUtsPatRecord(patRecord, { ...h.ctx, feed: 'refresh' })
    ).resolves.toEqual({ ok: false, status: 401, reason: 'account_blocked' });
  });
});

describe('checkUtsTokenRecord', () => {
  describe('the session rule', () => table(utsToken, sessionRule));
  describe('validation', () => table(utsToken, validation));
  describe('the signing key', () =>
    table(utsToken, [
      {
        name: 'a kid without the uts-token- prefix is refused',
        change: () => ({ kid: 'sts-key-1' }),
        expected: 'invalid',
      },
      {
        name: 'a feed key kid is refused',
        change: () => ({ kid: `${UTS_FEED_KID}abc` }),
        expected: 'invalid',
      },
      { name: 'a missing kid is refused', change: () => ({ kid: undefined }), expected: 'invalid' },
      {
        name: 'a 255-character kid is accepted',
        change: () => ({ kid: 'uts-token-'.padEnd(255, 'a') }),
        expected: 'ok',
      },
      {
        name: 'a 256-character kid is refused',
        change: () => ({ kid: 'uts-token-'.padEnd(256, 'a') }),
        expected: 'invalid',
      },
      {
        name: 'a kid in revoked_kids is refused',
        setup: (h, r) => list(h, { revokedKids: new Set([String(r.kid)]) }),
        expected: 'revoked_key',
      },
      {
        name: 'another kid in revoked_kids does not count',
        setup: h => list(h, { revokedKids: new Set([`${h.uts.kid}-old`]) }),
        expected: 'ok',
      },
      {
        name: 'a revoked key is named before a revoked session',
        setup: (h, r) =>
          list(h, { revokedKids: new Set([String(r.kid)]), revokedSids: new Set([SID]) }),
        expected: 'revoked_key',
      },
    ]));
});

/** A 503 carries the retry time the key set, bootstrap or feed reported. */
const UNAVAILABLE = {
  ok: false,
  status: 503,
  reason: 'revocation_unavailable',
  retryAfterSeconds: expect.any(Number),
};

describe.each([browser, utsToken])('$name fails closed', method => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses with 503 while a cold verifier cannot fetch the feed', async () => {
    h.feed.mode = 'fail';
    expect(await method.check(h, method.record(h))).toEqual({
      ...UNAVAILABLE,
      retryAfterSeconds: FEED_RETRY_MS / 1000,
    });
  });

  it('refuses with 503 while a cold verifier cannot fetch the key set the head verifies under', async () => {
    h.utsJwks.mode = 'fail';
    expect(await method.check(h, method.record(h))).toEqual(UNAVAILABLE);
    expect(h.feed.calls).toBe(0);
  });

  it('refuses with 503 while the bootstrap endpoint is down', async () => {
    h = await harness({ bootstrap: true });
    h.bootstrap.mode = 'fail';
    expect(await method.check(h, method.record(h))).toEqual(UNAVAILABLE);
  });

  it('loads a cold verifier through the bootstrap endpoint, in one call', async () => {
    h = await harness({ bootstrap: true });
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    expect(h.bootstrap.calls).toBe(1);
    expect(h.utsJwks.calls).toBe(0);
    expect(h.feed.calls).toBe(0);
  });

  it('accepts a held head up to 60 s old and refuses an older one', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));
    h = await harness();
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    h.feed.mode = 'fail';
    vi.setSystemTime(Date.now() + FEED_MAX_HEAD_AGE_MS);
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    vi.setSystemTime(Date.now() + 1);
    expect(await method.check(h, method.record(h))).toEqual(UNAVAILABLE);
  });

  it('decides on the refreshed copy once the held head is over 30 s old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-26T12:00:00Z'));
    h = await harness();
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    list(h, { revokedSids: new Set([SID]) });
    vi.setSystemTime(Date.now() + FEED_WAIT_AFTER_MS + 1);
    expect(await method.check(h, method.record(h))).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    expect(h.feed.calls).toBe(2);
  });

  it('makes no fetch on a warm verifier', async () => {
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    const fetches = [h.utsJwks.calls, h.feed.calls];
    expect(await method.check(h, method.record(h))).toEqual({ ok: true });
    expect([h.utsJwks.calls, h.feed.calls]).toEqual(fetches);
  });
});

describe('checkBrowserSession allowHeldDenialOnRefreshFailure', () => {
  it('returns held denial by default on refresh failure, and 503 when disabled', async () => {
    list(h, { revokedSids: new Set([SID]) });
    const record = browser.record(h) as BrowserSessionRecord;
    // Prime the held feed with a signed denial.
    expect(await h.verifier.checkBrowserSession(record, h.ctx)).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    // Simulate a feed refresh outage.
    h.feed.mode = 'fail';
    expect(await h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'refresh' })).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
    expect(
      await h.verifier.checkBrowserSession(record, {
        ...h.ctx,
        feed: 'refresh',
        allowHeldDenialOnRefreshFailure: false,
      })
    ).toEqual(UNAVAILABLE);
    // Held-only read still surfaces the cached denial directly.
    expect(await h.verifier.checkBrowserSession(record, { ...h.ctx, feed: 'held-only' })).toEqual({
      ok: false,
      status: 401,
      reason: 'revoked_session',
    });
  });
});

describe('a verifier without a UTS issuer', () => {
  const verifier = createVerifier({
    audience: AUDIENCE,
    environment: 'production',
    resourceMetadataUrl: RESOURCE_METADATA,
    sts: { issuer: STS_ISSUER, jwks: fakeJwks([]).source },
  });
  const ctx = { waitUntil: () => {} };

  it('rejects a record check as a programming error', async () => {
    await expect(
      verifier.checkBrowserSession({ sub: SUB, sid: SID, issuedAt: nowSeconds() }, ctx)
    ).rejects.toThrow('no uts');
    await expect(
      verifier.checkUtsTokenRecord(
        { sub: SUB, sid: SID, issuedAt: nowSeconds(), kid: 'uts-token-00-x' },
        ctx
      )
    ).rejects.toThrow('no uts');
  });
});
