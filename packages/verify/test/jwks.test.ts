import {
  UTS_FEED_KID_PREFIX as CanonicalUtsFeedKidPrefix,
  UTS_JWKS_INCOMPLETE_SIGNERS_HEADER,
  UTS_JWKS_OLDEST_AGE_HEADER,
  UTS_JWKS_OLDEST_READ_AT_HEADER,
  UTS_TOKEN_KID_PREFIX as CanonicalUtsTokenKidPrefix,
} from '@kilocode/sts-contracts';
import { exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JWKS_FETCH_TIMEOUT_MS,
  JWKS_MAX_RETRY_MS,
  JWKS_MAX_STALE_MS,
  JWKS_REFRESH_AFTER_MS,
  JWKS_RETRY_MS,
  JWKS_STALE_WAIT_MS,
  JWKS_TTL_MS,
  KEY_SET_OLDEST_AGE_HEADER,
  KEY_SET_OLDEST_READ_AT_HEADER,
  UNKNOWN_KID_REFRESH_INTERVAL_MS,
  UTS_FEED_KID_PREFIX,
  UTS_TOKEN_KID_PREFIX,
  createVerifier,
  httpJwksSource,
  type Verifier,
  type VerifyResult,
} from '../src/index';
import { newCallScope } from '../src/flight';
import { KEY_SET_INCOMPLETE_SIGNERS_HEADER, createKeySetCache, importKeySet } from '../src/jwks';
import {
  AUDIENCE,
  RESOURCE_METADATA,
  SCOPE,
  STS_ISSUER,
  STS_REGISTRY,
  STS_FOREIGN_ISSUER,
  UTS_FEED_KID,
  UTS_ISSUER,
  UTS_TOKEN_KID,
  bearer,
  createIssuer,
  drain,
  fakeAllTimers,
  freezeHeartbeats,
  gate,
  harness,
  sign,
  stsClaims,
  utsClaims,
  type Harness,
  type Issuer,
} from './helpers';

// Design 7 key-set caching and fail-closed rules, through the verifier (STS routes unless named).

let h: Harness;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-25T12:00:00Z'));
  h = await harness();
});

afterEach(() => {
  vi.useRealTimers();
});

function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

async function verifyWith(issuer: Issuer): Promise<VerifyResult> {
  return await h.verifier.verify(
    bearer(await sign(issuer, stsClaims())),
    { issuer: 'sts', scope: SCOPE },
    h.ctx
  );
}

const verify = () => verifyWith(h.sts);

it('verifies EdDSA from a mixed set when the runtime cannot import ML-DSA-87', async () => {
  const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
  h.stsJwks.keys.unshift(modern.jwk);
  const imports = vi.spyOn(crypto.subtle, 'importKey');
  try {
    imports.mockRejectedValueOnce(new DOMException('unsupported algorithm', 'NotSupportedError'));
    expect(await verify()).toMatchObject({ ok: true });
    expect(imports.mock.calls[0]?.[2]).toBe('ML-DSA-87');
    expect(await verifyWith(modern)).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'jwks_unavailable',
    });
    expect(await verify()).toMatchObject({ ok: true });
  } finally {
    imports.mockRestore();
  }
});

it('treats a wholly unsupported STS key set as unavailable for every kid', async () => {
  const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
  h.stsJwks.keys = [modern.jwk];
  const imports = vi.spyOn(crypto.subtle, 'importKey');
  try {
    imports.mockRejectedValueOnce(new DOMException('unsupported algorithm', 'NotSupportedError'));
    const unavailable = { ok: false, status: 503, reason: 'jwks_unavailable' };
    expect(await verifyWith(modern)).toMatchObject(unavailable);
    expect(await verify()).toMatchObject(unavailable);
  } finally {
    imports.mockRestore();
  }
});

it('propagates malformed AKP and unsupported Ed25519 import errors', async () => {
  const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
  const imports = vi.spyOn(crypto.subtle, 'importKey');
  try {
    const malformed = new DOMException('invalid key', 'DataError');
    imports.mockRejectedValueOnce(malformed);
    await expect(importKeySet({ keys: [modern.jwk] }, 'sts')).rejects.toBe(malformed);
    const unsupported = new DOMException('unsupported algorithm', 'NotSupportedError');
    imports.mockRejectedValueOnce(unsupported);
    await expect(importKeySet({ keys: [h.sts.jwk] }, 'sts')).rejects.toBe(unsupported);
  } finally {
    imports.mockRestore();
  }
});

it('skips mismatched algorithm metadata and private AKP material', async () => {
  const modern = await generateKeyPair('ML-DSA-87', { extractable: true });
  const classical = await generateKeyPair('EdDSA', { extractable: true });
  const akp = await exportJWK(modern.publicKey);
  const okp = await exportJWK(classical.publicKey);
  const keys = [
    { ...akp, kid: 'wrong-akp', alg: 'EdDSA' },
    { ...okp, kid: 'wrong-okp', alg: 'ML-DSA-87' },
    { ...akp, kid: 'unspecified', alg: undefined },
    { ...(await exportJWK(modern.privateKey)), kid: 'private' },
    { ...akp, kid: 'valid', alg: 'ML-DSA-87' },
  ];
  const imported = await importKeySet({ keys }, 'sts');
  expect([...imported.tokenKeys.keys()]).toEqual(['valid']);
});

it('accepts extra metadata on AKP keys and skips non-signature AKP keys', async () => {
  const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
  const keys = [
    {
      ...modern.jwk,
      kid: 'extra-sig',
      use: 'sig',
      key_ops: ['verify'],
      x5t: 'thumbprint',
      custom: 'metadata',
    },
    {
      ...modern.jwk,
      kid: 'extra-no-use',
      use: undefined,
      key_ops: ['verify'],
      custom: { nested: true },
    },
    { ...modern.jwk, kid: 'enc', use: 'enc' },
  ];
  const imported = await importKeySet({ keys }, 'sts');
  expect([...imported.tokenKeys.keys()]).toEqual(['extra-sig', 'extra-no-use']);
  for (const kid of ['extra-sig', 'extra-no-use']) {
    const key = imported.tokenKeys.get(kid);
    expect(key).toBeInstanceOf(CryptoKey);
    expect(key?.type).toBe('public');
    expect(key?.algorithm.name).toBe('ML-DSA-87');
    expect(key?.usages).toEqual(['verify']);
  }
  expect(imported.tokenKeys.has('enc')).toBe(false);
});

describe('AKP key reuse and rotation', () => {
  it('reuses unchanged AKP token and feed keys without importing', async () => {
    const token = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID, 'ML-DSA-87');
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID, 'ML-DSA-87');
    const body = { keys: [token.jwk, feed.jwk] };
    const first = await importKeySet(body, 'uts');
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const second = await importKeySet(body, 'uts', first.reuse);
      expect(imports).not.toHaveBeenCalled();
      expect(second.tokenKeys.get(token.kid)).toBe(first.tokenKeys.get(token.kid));
      expect(second.feedKeys.get(feed.kid)).toBe(first.feedKeys.get(feed.kid));
      expect(second.reuse.get(`token:${token.kid}`)?.key).toBe(first.tokenKeys.get(token.kid));
      expect(second.reuse.get(`feed:${feed.kid}`)?.key).toBe(first.feedKeys.get(feed.kid));
    } finally {
      imports.mockRestore();
    }
  });

  it('re-imports a rotated AKP key under the same kid and keeps other keys reused', async () => {
    const token = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID, 'ML-DSA-87');
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID, 'ML-DSA-87');
    const first = await importKeySet({ keys: [token.jwk, feed.jwk] }, 'uts');
    const rotated = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID, 'ML-DSA-87');
    const rotatedJwk = { ...rotated.jwk, kid: token.kid };
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const second = await importKeySet({ keys: [rotatedJwk, feed.jwk] }, 'uts', first.reuse);
      expect(imports).toHaveBeenCalledTimes(1);
      expect(second.tokenKeys.get(token.kid)).not.toBe(first.tokenKeys.get(token.kid));
      expect(second.feedKeys.get(feed.kid)).toBe(first.feedKeys.get(feed.kid));
      expect(second.reuse.get(`token:${token.kid}`)).toEqual({
        material: rotated.jwk.pub,
        key: second.tokenKeys.get(token.kid),
      });
    } finally {
      imports.mockRestore();
    }
  });

  it('re-imports a kid that rotates between OKP and AKP in either direction', async () => {
    const classical = await createIssuer(STS_ISSUER, '', 'EdDSA');
    const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
    const modernJwk = { ...modern.jwk, kid: classical.kid };
    const first = await importKeySet({ keys: [classical.jwk] }, 'sts');
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    try {
      const second = await importKeySet({ keys: [modernJwk] }, 'sts', first.reuse);
      expect(imports).toHaveBeenCalledTimes(1);
      expect(second.tokenKeys.get(classical.kid)).not.toBe(first.tokenKeys.get(classical.kid));
      expect(second.reuse.get(`token:${classical.kid}`)?.material).toBe(modern.jwk.pub);

      const third = await importKeySet({ keys: [classical.jwk] }, 'sts', second.reuse);
      expect(imports).toHaveBeenCalledTimes(2);
      expect(third.tokenKeys.get(classical.kid)).not.toBe(second.tokenKeys.get(classical.kid));
      expect(third.reuse.get(`token:${classical.kid}`)?.material).toBe(classical.jwk['x']);
    } finally {
      imports.mockRestore();
    }
  });

  it('reuses an AKP key across a JWKS refresh and keeps a positive verification cached', async () => {
    const modern = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
    h.stsJwks.keys = [modern.jwk];
    const token = await sign(modern, stsClaims());
    const verifyToken = () =>
      h.verifier.verify(bearer(token), { issuer: 'sts', scope: SCOPE }, h.ctx);
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    const verifies = vi.spyOn(crypto.subtle, 'verify');
    try {
      expect(await verifyToken()).toMatchObject({ ok: true });
      expect(imports).toHaveBeenCalledTimes(1);
      expect(verifies).toHaveBeenCalledTimes(1);
      imports.mockClear();
      verifies.mockClear();

      advance(JWKS_REFRESH_AFTER_MS);
      expect(await verifyToken()).toMatchObject({ ok: true });
      await drain(h.background);
      expect(h.stsJwks.calls).toBe(2);
      expect(imports).not.toHaveBeenCalled();

      expect(await verifyToken()).toMatchObject({ ok: true });
      expect(verifies).not.toHaveBeenCalled();
    } finally {
      imports.mockRestore();
      verifies.mockRestore();
    }
  });

  it('invalidates an AKP key and cached verification when its pub material rotates under the same kid', async () => {
    const original = await createIssuer(STS_ISSUER, '', 'ML-DSA-87');
    const { privateKey, publicKey } = await generateKeyPair('ML-DSA-87', { extractable: true });
    const exported = await exportJWK(publicKey);
    const rotated: Issuer = {
      issuer: STS_ISSUER,
      kid: original.kid,
      jwk: { ...exported, kid: original.kid, alg: 'ML-DSA-87', use: 'sig' },
      privateKey,
    };
    h.stsJwks.keys = [original.jwk];
    const oldToken = await sign(original, stsClaims());
    const newToken = await sign(rotated, stsClaims());
    const verifyToken = (token: string) =>
      h.verifier.verify(bearer(token), { issuer: 'sts', scope: SCOPE }, h.ctx);
    const imports = vi.spyOn(crypto.subtle, 'importKey');
    try {
      expect(await verifyToken(oldToken)).toMatchObject({ ok: true });
      expect(imports).toHaveBeenCalledTimes(1);
      imports.mockClear();

      h.stsJwks.keys = [rotated.jwk];
      advance(JWKS_REFRESH_AFTER_MS);
      // Revalidates the cached old token while starting the due key-set refresh.
      expect(await verifyToken(oldToken)).toMatchObject({ ok: true });
      await drain(h.background);
      expect(h.stsJwks.calls).toBe(2);
      expect(imports).toHaveBeenCalledTimes(1);

      expect(await verifyToken(oldToken)).toMatchObject({
        ok: false,
        status: 401,
        reason: 'signature',
      });
      expect(await verifyToken(newToken)).toMatchObject({ ok: true });
      expect(imports).toHaveBeenCalledTimes(1);
    } finally {
      imports.mockRestore();
    }
  });
});

describe('foreign STS issuer key set', () => {
  it('refuses a foreign-iss token without fetching another key set', async () => {
    const result = await h.verifier.verify(
      bearer(await sign(h.sts, stsClaims({ iss: STS_FOREIGN_ISSUER }))),
      { issuer: 'sts', scope: SCOPE },
      h.ctx
    );
    expect(result).toMatchObject({ ok: false, status: 401, reason: 'issuer' });
    expect(h.stsJwks.calls).toBe(0);
  });
});

describe('key-set lifetime', () => {
  // `waits`: whether the request waits for the fetch it starts (held open by a gate) or answers
  // from the cache while the fetch runs in the background under its waitUntil.
  it.each([
    ['a request inside 4 minutes uses the cache', JWKS_REFRESH_AFTER_MS - 1, 1, false],
    [
      'a request after 4 minutes answers at once and refreshes in the background',
      JWKS_REFRESH_AFTER_MS,
      2,
      false,
    ],
    ['a request after expiry waits for a synchronous refresh', JWKS_TTL_MS, 2, true],
  ])('%s', async (_name, after, fetches, waits) => {
    expect(await verify()).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(1);
    advance(after);
    const held = gate();
    h.stsJwks.gate = held;
    let settled = false;
    const pending = verify().then(result => {
      settled = true;
      return result;
    });
    if (waits) {
      await vi.waitFor(() => expect(h.stsJwks.calls).toBe(fetches));
      expect(settled).toBe(false);
      held.release();
      expect(await pending).toMatchObject({ ok: true });
    } else {
      expect(await pending).toMatchObject({ ok: true });
      expect(h.background).toHaveLength(fetches - 1);
      held.release();
    }
    await drain(h.background);
    expect(h.stsJwks.calls).toBe(fetches);
  });

  it('starts only one background refresh for many requests after 4 minutes', async () => {
    await verify();
    advance(JWKS_REFRESH_AFTER_MS);
    h.stsJwks.gate = gate();
    const results = await Promise.all(Array.from({ length: 5 }, () => verify()));
    expect(results.every(result => result.ok)).toBe(true);
    expect(h.stsJwks.calls).toBe(2);
    expect(h.background).toHaveLength(1);
    h.stsJwks.gate.release();
    await drain(h.background);
  });

  it('drops a key the issuer removed at the next refresh', async () => {
    await verify();
    h.stsJwks.keys = [];
    advance(JWKS_TTL_MS);
    expect(await verify()).toMatchObject({ ok: false, status: 401, reason: 'unknown_kid' });
  });
});

describe('the last good set while the issuer is unreachable', () => {
  // A UTS rule: an STS set never serves past its 5-minute lifetime (last test of this block).
  async function verifyUtsWith(issuer: Issuer): Promise<VerifyResult> {
    return await h.verifier.verify(
      bearer(await sign(issuer, utsClaims())),
      { issuer: 'uts', scope: SCOPE },
      h.ctx
    );
  }
  const verifyUts = () => verifyUtsWith(h.uts);

  it.each([
    ['serves past expiry while the issuer fails', JWKS_TTL_MS, { ok: true }],
    ['serves up to just under 24 hours', JWKS_MAX_STALE_MS - 1, { ok: true }],
    [
      'refuses with 503 once the set is 24 hours old',
      JWKS_MAX_STALE_MS,
      { ok: false, status: 503, error: 'temporarily_unavailable', reason: 'jwks_unavailable' },
    ],
  ])('%s', async (_name, after, expected) => {
    await verifyUts();
    h.utsJwks.mode = 'fail';
    advance(after);
    expect(await verifyUts()).toMatchObject(expected);
  });

  it('serves the stale set only while the issuer is unreachable', async () => {
    await verifyUts();
    advance(JWKS_TTL_MS);
    // The issuer answers with a set that no longer holds the key: the stale set is not consulted.
    const replacement = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    h.utsJwks.keys = [replacement.jwk, h.feedSigner.jwk];
    expect(await verifyUts()).toMatchObject({ ok: false, status: 401, reason: 'unknown_kid' });
  });

  it('does not retry the issuer on every request during the backoff', async () => {
    await verifyUts();
    await drain(h.background);
    h.utsJwks.mode = 'fail';
    advance(JWKS_TTL_MS);
    await verifyUts();
    await verifyUts();
    await drain(h.background);
    expect(h.utsJwks.calls).toBe(2);
    advance(JWKS_RETRY_MS);
    await verifyUts();
    await drain(h.background);
    expect(h.utsJwks.calls).toBe(3);
  });

  it('doubles the retry wait per failure while the last good set serves, up to 60 s', async () => {
    await verifyUts();
    await drain(h.background);
    h.utsJwks.mode = 'fail';
    advance(JWKS_TTL_MS);
    const waits: number[] = [];
    for (let failures = 1; failures <= 6; failures++) {
      const calls = h.utsJwks.calls;
      expect(await verifyUts()).toMatchObject({ ok: true });
      await drain(h.background);
      expect(h.utsJwks.calls).toBe(calls + 1);
      // The wait: no fetch one millisecond before it, the next fetch at it.
      const wait = Math.min(JWKS_MAX_RETRY_MS, JWKS_RETRY_MS * 2 ** (failures - 1));
      advance(wait - 1);
      await verifyUts();
      await drain(h.background);
      expect(h.utsJwks.calls).toBe(calls + 1);
      advance(1);
      waits.push(wait);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  });

  it('keeps a 5 s retry wait when no set was ever loaded', async () => {
    h.stsJwks.mode = 'fail';
    for (let i = 0; i < 3; i++) {
      expect(await verify()).toMatchObject({ status: 503, headers: { 'retry-after': '5' } });
      advance(JWKS_RETRY_MS);
    }
    expect(h.stsJwks.calls).toBe(3);
  });

  it('serves the last good set once a refresh of an expired set has not answered in 1 s', async () => {
    await verifyUts();
    advance(JWKS_TTL_MS);
    h.utsJwks.mode = 'hang';
    const token = await sign(h.uts, utsClaims());
    fakeAllTimers();
    let settled = false;
    const pending = h.verifier
      .verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx)
      .then(result => {
        settled = true;
        return result;
      });
    await vi.advanceTimersByTimeAsync(JWKS_STALE_WAIT_MS - 1);
    expect(h.utsJwks.calls).toBe(2);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: true });
  });

  it('waits the whole fetch timeout for a kid the last good set lacks', async () => {
    await verifyUts();
    advance(JWKS_TTL_MS);
    h.utsJwks.mode = 'hang';
    const token = await sign(await createIssuer(UTS_ISSUER, UTS_TOKEN_KID), utsClaims());
    fakeAllTimers();
    let settled = false;
    const pending = h.verifier
      .verify(bearer(token), { issuer: 'uts', scope: SCOPE }, h.ctx)
      .then(result => {
        settled = true;
        return result;
      });
    await vi.advanceTimersByTimeAsync(JWKS_FETCH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
  });

  it('never serves an STS set past its 5-minute lifetime', async () => {
    await verify();
    h.stsJwks.mode = 'fail';
    advance(JWKS_TTL_MS - 1);
    expect(await verify()).toMatchObject({ ok: true });
    advance(1);
    expect(await verify()).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
  });
});

describe('missing key set', () => {
  it('answers 503 with Retry-After at a cold start, and retries after the backoff', async () => {
    h.stsJwks.mode = 'fail';
    const first = await verify();
    expect(first).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
    if (first.ok) throw new Error('expected a failure');
    expect(Number(first.headers['retry-after'])).toBe(JWKS_RETRY_MS / 1000);
    await verify();
    expect(h.stsJwks.calls).toBe(1);
    h.stsJwks.mode = 'ok';
    advance(JWKS_RETRY_MS);
    expect(await verify()).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(2);
  });

  it('answers 503 once a hung fetch passes its timeout', async () => {
    h.stsJwks.mode = 'hang';
    const pending = verify();
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(1));
    advance(JWKS_FETCH_TIMEOUT_MS);
    expect(await pending).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
  });
});

describe('unknown kid', () => {
  let stranger: Issuer;
  beforeEach(async () => {
    stranger = await createIssuer(STS_ISSUER);
    await verify();
  });

  // Each step: move the clock, then verify with the issuer key ('known') or a kid the set lacks
  // ('stranger'); `fetches` counts key-set fetches after the whole sequence, the cold one included.
  type Step = { after: number; with: 'known' | 'stranger' };
  it.each<[string, Step[], number]>([
    ['an unknown kid refreshes the set once', [{ after: 0, with: 'stranger' }], 2],
    [
      'a second unknown kid within 5 minutes does not refresh',
      [
        { after: 0, with: 'stranger' },
        { after: 60_000, with: 'stranger' },
      ],
      2,
    ],
    [
      'an unknown kid 5 minutes after the last unknown-kid refresh refreshes again',
      [
        { after: 0, with: 'stranger' },
        // Keeps the set fresh through its own 4-minute background refresh (fetch 3).
        { after: JWKS_REFRESH_AFTER_MS, with: 'known' },
        { after: UNKNOWN_KID_REFRESH_INTERVAL_MS - JWKS_REFRESH_AFTER_MS, with: 'stranger' },
      ],
      4,
    ],
  ])('%s', async (_name, steps, fetches) => {
    for (const step of steps) {
      advance(step.after);
      const result = await verifyWith(step.with === 'known' ? h.sts : stranger);
      await drain(h.background);
      expect(result).toMatchObject(
        step.with === 'known' ? { ok: true } : { ok: false, status: 401, reason: 'unknown_kid' }
      );
    }
    expect(h.stsJwks.calls).toBe(fetches);
  });

  it('accepts a key that appears in the set, found by the unknown-kid refresh', async () => {
    h.stsJwks.keys = [h.sts.jwk, stranger.jwk];
    expect(await verifyWith(stranger)).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(2);
  });

  it('answers 503 when the unknown-kid refresh fails', async () => {
    h.stsJwks.mode = 'fail';
    expect(await verifyWith(stranger)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
  });

  it('keeps answering 503 for an unknown kid while its failed refresh cools down', async () => {
    h.stsJwks.mode = 'fail';
    expect(await verifyWith(stranger)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
    // The refresh failed, so the set never confirmed the kid is absent: the next request must
    // retry later, not refuse the token as unknown.
    expect(await verifyWith(stranger)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
    expect(h.stsJwks.calls).toBe(2);
  });

  it('joins the background refresh a due set starts for an unknown kid instead of fetching twice', async () => {
    h.stsJwks.keys = [h.sts.jwk, stranger.jwk];
    advance(JWKS_REFRESH_AFTER_MS);
    const held = gate();
    h.stsJwks.gate = held;
    const pending = verifyWith(stranger);
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(2));
    // One due refresh serves the lookup; the unknown kid does not start a second fetch.
    await Promise.resolve();
    expect(h.stsJwks.calls).toBe(2);
    held.release();
    expect(await pending).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(2);
  });

  it('waits for the due refresh instead of answering 401 for a confirmed unknown kid', async () => {
    expect(await verifyWith(stranger)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
    expect(h.stsJwks.calls).toBe(2);
    h.stsJwks.keys = [h.sts.jwk, stranger.jwk];
    advance(JWKS_REFRESH_AFTER_MS);
    expect(await verifyWith(stranger)).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(3);
  });

  it('computes Retry-After from the earliest next refresh during an unconfirmed unknown-kid cooldown', async () => {
    h.stsJwks.mode = 'fail';
    expect(await verifyWith(stranger)).toMatchObject({
      ok: false,
      status: 503,
      reason: 'jwks_unavailable',
    });
    expect(h.stsJwks.calls).toBe(2);

    // Past the short fetch backoff, still inside the unknown-kid anti-DoS interval: no extra fetch,
    // and Retry-After points at the scheduled refresh (~4 minutes) instead of clamping to 1 s.
    advance(JWKS_RETRY_MS + 1);
    const duringCooldown = await verifyWith(stranger);
    expect(duringCooldown).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
    expect(!duringCooldown.ok && Number(duringCooldown.headers['retry-after'])).toBeGreaterThan(60);
    expect(h.stsJwks.calls).toBe(2);

    // Once the scheduled refresh becomes due, the next lookup joins it and admits the key.
    h.stsJwks.mode = 'ok';
    h.stsJwks.keys = [h.sts.jwk, stranger.jwk];
    advance(JWKS_REFRESH_AFTER_MS);
    expect(await verifyWith(stranger)).toMatchObject({ ok: true });
    expect(h.stsJwks.calls).toBe(3);
  });

  it('does not refresh twice for an unknown kid at a cold start', async () => {
    const fresh = await harness();
    h = fresh;
    expect(await verifyWith(stranger)).toMatchObject({ ok: false, reason: 'unknown_kid' });
    expect(fresh.stsJwks.calls).toBe(1);
  });

  it('counts a refresh whose request was cancelled against the limit', async () => {
    // Each attack request carries an unknown kid and is cancelled while its refresh is in flight.
    freezeHeartbeats();
    h.stsJwks.mode = 'hang';
    const token = await sign(stranger, stsClaims());
    const results: Promise<VerifyResult>[] = [];
    // 1.5 s apart: past the 1 s abandonment mark, inside the 7.5 s fetch timeout, for 3 minutes.
    for (let step = 0; step < 120; step++) {
      results.push(h.verifier.verify(bearer(token), { issuer: 'sts', scope: SCOPE }, h.ctx));
      advance(1_500);
    }
    advance(JWKS_FETCH_TIMEOUT_MS);
    const settled = await Promise.all(results);
    // The cold fetch and the one unknown-kid refresh; nothing else in 3 minutes. The refresh
    // never landed, so its requests answer the retryable failure, never an absent key.
    expect(h.stsJwks.calls).toBe(2);
    expect(settled.slice(1).every(r => !r.ok && r.reason === 'jwks_unavailable')).toBe(true);
  });
});

describe('concurrent refreshes', () => {
  it('merges concurrent cold lookups into one fetch', async () => {
    h = await harness();
    h.stsJwks.gate = gate();
    const pending = Array.from({ length: 10 }, () => verify());
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(1));
    h.stsJwks.gate.release();
    const results = await Promise.all(pending);
    expect(results.every(result => result.ok)).toBe(true);
    expect(h.stsJwks.calls).toBe(1);
  });
});

describe('the waiter limit of one key-set load', () => {
  const FETCH_MS = 200;
  const REQUESTS = 300;
  const unavailable = { ok: false, status: 503, reason: 'jwks_unavailable' };

  function verifierWith(maxKeySetWaiters?: number): Verifier<false> {
    return createVerifier({
      audience: AUDIENCE,
      environment: 'production',
      sts: {
        issuer: STS_ISSUER,
        jwks: h.stsJwks.source,
        scopeRegistry: STS_REGISTRY,
        maxKeySetWaiters,
      },
    });
  }

  const signMany = (issuer: Issuer, count: number): Promise<string[]> =>
    Promise.all(Array.from({ length: count }, () => sign(issuer, stsClaims())));

  const verifyAll = (verifier: Verifier<false>, tokens: string[]): Promise<VerifyResult>[] =>
    tokens.map(token => verifier.verify(bearer(token), { issuer: 'sts', scope: SCOPE }, h.ctx));

  /**
   * Holds the key-set answer back for `FETCH_MS` of real time: the waiters poll on real timers
   * while real WebCrypto imports the keys, which a fake clock cannot drive.
   */
  function slowFetch(): void {
    const held = gate();
    h.stsJwks.gate = held;
    setTimeout(held.release, FETCH_MS);
  }

  // The request that owns the fetch does not wait on another request, so it takes no slot.
  it.each([
    ['the default', undefined, 129],
    ['a lower limit', 2, 3],
    ['Infinity', Infinity, REQUESTS],
  ])('admits up to %s on a cold cache', async (_name, limit, admitted) => {
    const tokens = await signMany(h.sts, REQUESTS);
    slowFetch();
    const results = await Promise.all(verifyAll(verifierWith(limit), tokens));
    expect(results.filter(result => result.ok)).toHaveLength(admitted);
    for (const refused of results.slice(admitted)) expect(refused).toMatchObject(unavailable);
    expect(h.stsJwks.calls).toBe(1);
  });

  it('admits valid tokens that arrive after forged ones when the limit is Infinity', async () => {
    const stranger = await createIssuer(STS_ISSUER);
    const forged = [
      ...(await signMany({ ...stranger, kid: h.sts.kid }, REQUESTS / 2)),
      ...(await signMany(stranger, REQUESTS / 2)),
    ];
    const valid = await signMany(h.sts, REQUESTS);
    slowFetch();
    const verifier = verifierWith(Infinity);
    const refused = verifyAll(verifier, forged);
    const accepted = verifyAll(verifier, valid);
    for (const result of await Promise.all(accepted)) expect(result).toMatchObject({ ok: true });
    for (const result of await Promise.all(refused)) {
      expect(result).toMatchObject({ ok: false, status: 401 });
    }
    expect(h.stsJwks.calls).toBe(1);
  });

  it('ends every wait at the fetch timeout when the limit is Infinity', async () => {
    const tokens = await signMany(h.sts, REQUESTS);
    h.stsJwks.mode = 'hang';
    const pending = verifyAll(verifierWith(Infinity), tokens);
    await vi.waitFor(() => expect(h.stsJwks.calls).toBe(1));
    advance(JWKS_FETCH_TIMEOUT_MS);
    for (const result of await Promise.all(pending)) expect(result).toMatchObject(unavailable);
    expect(h.stsJwks.calls).toBe(1);
  });

  it('keeps the limit of each verifier when two share a source', async () => {
    const tokens = await signMany(h.sts, 4);
    const unlimited = verifierWith(Infinity);
    const limited = verifierWith(1);
    slowFetch();
    const all = await Promise.all(verifyAll(unlimited, tokens));
    expect(all.every(result => result.ok)).toBe(true);
    slowFetch();
    const some = await Promise.all(verifyAll(limited, tokens));
    expect(some.map(result => result.ok)).toEqual([true, true, false, false]);
  });

  it.each([0, -1, 1.5, NaN, -Infinity])('refuses %s as a limit', limit => {
    expect(() => verifierWith(limit)).toThrow();
  });
});

describe('the HTTPS key-set source', () => {
  it('fetches <issuer>/.well-known/jwks.json with the signal and parses the body', async () => {
    const seen: string[] = [];
    const source = httpJwksSource('https://sts.test/', async (url, init) => {
      seen.push(url);
      expect(init.signal).toBeInstanceOf(AbortSignal);
      return Response.json({ keys: [] });
    });
    expect(await source(AbortSignal.timeout(1000))).toEqual({
      body: { keys: [] },
      age: null,
      oldestAge: null,
      oldestReadAtSeconds: null,
      incompleteSigners: null,
    });
    expect(seen).toEqual(['https://sts.test/.well-known/jwks.json']);
  });

  it.each([
    ['a non-200 answer', () => new Response('no', { status: 503 })],
    ['a body that is not JSON', () => new Response('not json', { status: 200 })],
  ])('rejects %s', async (_name, answer) => {
    const source = httpJwksSource('https://sts.test', async () => answer());
    await expect(source(AbortSignal.timeout(1000))).rejects.toThrow();
  });

  /** A 302 to another origin, as a fetch that honours `redirect: 'manual'` answers it. */
  const redirect = () =>
    new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/jwks.json' } });
  /** A 200 whose read-only `redirected` or `type` is set, as a followed redirect answers. */
  const followed = (property: 'redirected' | 'type', value: unknown) => () => {
    const response = Response.json({ keys: [] });
    Object.defineProperty(response, property, { value });
    return response;
  };
  it.each([
    ['a 302', redirect, 'HTTP 302'],
    ['a response that followed a redirect anyway', followed('redirected', true), 'HTTP 200'],
    ['an opaque redirect', followed('type', 'opaqueredirect'), 'HTTP 200'],
  ])('refuses %s, naming only its status', async (_name, answer, detail) => {
    const source = httpJwksSource('https://uts.test', async () => answer());
    const refused = await source(AbortSignal.timeout(1000)).then(
      () => null,
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(Error);
    expect(String(refused)).toBe(`Error: key set answered ${detail}`);
  });

  it('never follows a redirect: the cache keeps the last good set', async () => {
    const issuer = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const elsewhere = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const ages = { age: '0', [KEY_SET_OLDEST_AGE_HEADER]: '0' };
    let moved = false;
    const modes: string[] = [];
    // Once moved, a manual request gets the 302 and a followed one the other origin's valid set.
    const source = httpJwksSource(UTS_ISSUER, async (_url, init) => {
      modes.push(init.redirect);
      if (!moved) return Response.json({ keys: [issuer.jwk, feed.jwk] }, { headers: ages });
      if (init.redirect === 'manual') return redirect();
      return Response.json({ keys: [elsewhere.jwk, feed.jwk] }, { headers: ages });
    });
    const keySet = createKeySetCache(source, 'uts');
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({ status: 'key' });
    moved = true;
    advance(JWKS_TTL_MS);
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({ status: 'key' });
    expect(await keySet.key(elsewhere.kid, newCallScope())).toMatchObject({
      status: 'unavailable',
    });
    expect(modes).toEqual(['manual', 'manual']);
  });

  // Each row: the `Age` and `Kilo-Key-Set-Oldest-Age` headers sent (absent when undefined), and
  // the ages the source answers, or 'rejects' (a failed fetch).
  type AgeRow = [
    string,
    string | undefined,
    string | undefined,
    [number | null, number | null] | 'rejects',
  ];
  it.each<AgeRow>([
    ['bounds a legacy oldest age by the whole Age (cache residence)', '30', '600', [30, 630]],
    ['bounds a legacy oldest age equal to Age by the whole Age', '600', '600', [600, 1200]],
    ['reads zero ages', '0', '0', [0, 0]],
    ['answers null for absent headers', undefined, undefined, [null, null]],
    ['answers null for an absent oldest age', '30', undefined, [30, null]],
    ['answers null for an absent Age', undefined, '600', [null, 600]],
    ['bounds a legacy oldest age below Age by the whole Age', '30', '20', [30, 50]],
    ['rejects a fractional Age', '1.5', '600', 'rejects'],
    ['rejects a negative Age', '-1', '600', 'rejects'],
    ['rejects two Age values', '5, 6', '600', 'rejects'],
    ['rejects an Age that is not a number', 'abc', '600', 'rejects'],
    ['rejects an empty oldest age', '30', '', 'rejects'],
    ['rejects a malformed oldest age', '30', '6e2', 'rejects'],
  ])('%s', async (_name, age, oldest, expected) => {
    const headers = new Headers();
    if (age !== undefined) headers.set('age', age);
    if (oldest !== undefined) headers.set(KEY_SET_OLDEST_AGE_HEADER, oldest);
    const source = httpJwksSource('https://uts.test', async () =>
      Response.json({ keys: [] }, { headers })
    );
    if (expected === 'rejects') {
      await expect(source(AbortSignal.timeout(1000))).rejects.toThrow();
    } else {
      expect(await source(AbortSignal.timeout(1000))).toMatchObject({
        age: expected[0],
        oldestAge: expected[1],
      });
    }
  });

  it('reads the absolute oldest-read-at header and does not inflate the oldest age', async () => {
    const headers = new Headers({ age: '30' });
    headers.set(KEY_SET_OLDEST_AGE_HEADER, '600');
    headers.set(KEY_SET_OLDEST_READ_AT_HEADER, '1795000000');
    const source = httpJwksSource('https://uts.test', async () =>
      Response.json({ keys: [] }, { headers })
    );
    expect(await source(AbortSignal.timeout(1000))).toMatchObject({
      age: 30,
      oldestAge: 600,
      oldestReadAtSeconds: 1795000000,
    });
  });

  it('rejects a malformed oldest-read-at header', async () => {
    const headers = new Headers({ age: '0' });
    headers.set(KEY_SET_OLDEST_AGE_HEADER, '0');
    headers.set(KEY_SET_OLDEST_READ_AT_HEADER, 'soon');
    const source = httpJwksSource('https://uts.test', async () =>
      Response.json({ keys: [] }, { headers })
    );
    await expect(source(AbortSignal.timeout(1000))).rejects.toThrow();
  });

  it('stops serving a set at its absolute oldest read plus 24 hours, not its fetch plus 24 hours', async () => {
    const issuer = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    // The oldest keys were read 23 hours ago, but the (cache-served) ages claim they are fresh.
    const oldestReadAtSeconds = Math.floor((Date.now() - 23 * 60 * 60_000) / 1000);
    let down = false;
    const keySet = createKeySetCache(async () => {
      if (down) throw new Error('issuer down');
      return {
        body: { keys: [issuer.jwk, feed.jwk] },
        age: 0,
        oldestAge: 0,
        oldestReadAtSeconds,
      };
    }, 'uts');
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({ status: 'key' });
    down = true;
    advance(60 * 60_000 + 1_000);
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({
      status: 'unavailable',
    });
  });

  it('accepts a cached new-header response whose Age grew past its oldest age, bounded by the absolute read', async () => {
    const issuer = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    // Emitted with Age 0 / Oldest-Age 0 / Read-At T, then served from cache: an Age above
    // the frozen Oldest-Age must not reject the set, and the 24-hour limit counts from T.
    const oldestReadAtSeconds = Math.floor((Date.now() - 23 * 60 * 60_000) / 1000);
    let down = false;
    const source = httpJwksSource(UTS_ISSUER, async () => {
      if (down) throw new Error('issuer down');
      const headers = new Headers({ age: '5' });
      headers.set(KEY_SET_OLDEST_AGE_HEADER, '0');
      headers.set(KEY_SET_OLDEST_READ_AT_HEADER, String(oldestReadAtSeconds));
      return Response.json({ keys: [issuer.jwk, feed.jwk] }, { headers });
    });
    const keySet = createKeySetCache(source, 'uts');
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({ status: 'key' });
    down = true;
    advance(60 * 60_000 + 1_000);
    expect(await keySet.key(issuer.kid, newCallScope())).toMatchObject({
      status: 'unavailable',
    });
  });
});

describe('key-set validation', () => {
  it.each([
    [
      'skips keys that are not Ed25519',
      (k: Record<string, unknown>) => [{ kty: 'EC', crv: 'P-256', kid: 'ec', x: 'a', y: 'b' }, k],
      1,
    ],
    [
      'skips keys marked for another use',
      (k: Record<string, unknown>) => [{ ...k, kid: 'other', use: 'enc' }, k],
      1,
    ],
    ['skips keys without kid', (k: Record<string, unknown>) => [{ ...k, kid: undefined }], 0],
    [
      'never takes a feed-prefixed key as an STS token key',
      (k: Record<string, unknown>) => [{ ...k, kid: `${UTS_FEED_KID}x` }],
      0,
    ],
  ])('%s', async (_name, build, count) => {
    const keys = await importKeySet({ keys: build(h.sts.jwk) }, 'sts');
    expect(keys.tokenKeys.size).toBe(count);
    expect(keys.feedKeys.size).toBe(0);
  });

  it('splits a UTS set into token keys and feed keys by kid prefix, skipping other kids', async () => {
    const token = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const unprefixed = await createIssuer(UTS_ISSUER);
    const keys = await importKeySet({ keys: [token.jwk, feed.jwk, unprefixed.jwk] }, 'uts');
    expect([...keys.tokenKeys.keys()]).toEqual([token.kid]);
    expect([...keys.feedKeys.keys()]).toEqual([feed.kid]);
  });

  it('never takes an ES384 key for an access-token or feed key, under any kid', async () => {
    const token = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    const oidc = await exportJWK((await generateKeyPair('ES384')).publicKey);
    const es384 = (kid: string) => ({ ...oidc, kid, alg: 'ES384', use: 'sig' });
    const thumbprint = 'A'.repeat(43);
    const keys = await importKeySet(
      {
        keys: [
          token.jwk,
          feed.jwk,
          es384(`uts-oidc-00-${thumbprint}`),
          es384(`uts-token-00-${thumbprint}`),
          es384(`uts-feed-0-${thumbprint}`),
        ],
      },
      'uts'
    );
    expect([...keys.tokenKeys.keys()]).toEqual([token.kid]);
    expect([...keys.feedKeys.keys()]).toEqual([feed.kid]);
    expect([...keys.unsupportedKids]).toEqual([]);
  });

  it.each([
    ['a duplicate kid', (k: Record<string, unknown>) => ({ keys: [k, k] })],
    ['a body without keys', () => ({})],
    ['keys that are not an array', () => ({ keys: {} })],
  ])('refuses %s', async (_name, build) => {
    await expect(importKeySet(build(h.sts.jwk), 'sts')).rejects.toThrow();
  });

  it('refuses a UTS set with no token key or no feed key, so a degraded answer never lands', async () => {
    const token = await createIssuer(UTS_ISSUER, UTS_TOKEN_KID);
    const feed = await createIssuer(UTS_ISSUER, UTS_FEED_KID);
    await expect(importKeySet({ keys: [feed.jwk] }, 'uts')).rejects.toThrow();
    await expect(importKeySet({ keys: [token.jwk] }, 'uts')).rejects.toThrow();
    await expect(importKeySet({ keys: [token.jwk, feed.jwk] }, 'uts')).resolves.toBeDefined();
  });
});

describe('the default key-set source shared per isolate', () => {
  /** A global `fetch` stub that serves `keys` at the STS key-set URL and counts its calls. */
  function stubKeySetFetch(keys: () => unknown[]) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${STS_ISSUER}/.well-known/jwks.json`) return Response.json({ keys: keys() });
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /** Without `registered`, the verifier takes the shipped registry, which grants no scope here. */
  function stsVerifier(registered = true): Verifier<false> {
    return createVerifier({
      audience: AUDIENCE,
      environment: 'production',
      resourceMetadataUrl: RESOURCE_METADATA,
      sts: {
        issuer: STS_ISSUER,
        jwks: httpJwksSource(STS_ISSUER),
        ...(registered ? { scopeRegistry: STS_REGISTRY } : {}),
      },
    });
  }

  async function verifyOn(verifier: Verifier<false>, issuer: Issuer): Promise<VerifyResult> {
    const result = await verifier.verify(
      bearer(await sign(issuer, stsClaims())),
      { issuer: 'sts', scope: SCOPE },
      h.ctx
    );
    await drain(h.background);
    return result;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns one source per issuer URL while the global fetch is the same function', () => {
    stubKeySetFetch(() => []);
    const source = httpJwksSource('https://shared.test');
    expect(httpJwksSource('https://shared.test/')).toBe(source);
    expect(httpJwksSource('https://other.test')).not.toBe(source);
    stubKeySetFetch(() => []);
    expect(httpJwksSource('https://shared.test')).not.toBe(source);
  });

  it('gives every call with its own fetcher a separate source', () => {
    const fetcher = async () => Response.json({ keys: [] });
    expect(httpJwksSource('https://shared.test', fetcher)).not.toBe(
      httpJwksSource('https://shared.test', fetcher)
    );
  });

  it('reads the global fetch at fetch time, not when the source is made', async () => {
    stubKeySetFetch(() => []);
    const source = httpJwksSource(STS_ISSUER);
    const later = stubKeySetFetch(() => [h.sts.jwk]);
    expect((await source(AbortSignal.timeout(1000))).body).toEqual({ keys: [h.sts.jwk] });
    expect(later).toHaveBeenCalledOnce();
  });

  it('fetches the key set once for every verifier built from the default source', async () => {
    const fetchMock = stubKeySetFetch(() => [h.sts.jwk]);
    const first = stsVerifier();
    const second = stsVerifier();
    expect(await verifyOn(first, h.sts)).toMatchObject({ ok: true });
    expect(await verifyOn(second, h.sts)).toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('keeps the scope registry per verifier while the keys are shared', async () => {
    const fetchMock = stubKeySetFetch(() => [h.sts.jwk]);
    const registered = stsVerifier();
    const unregistered = stsVerifier(false);
    expect(await verifyOn(registered, h.sts)).toMatchObject({ ok: true });
    expect(await verifyOn(unregistered, h.sts)).toMatchObject({
      ok: false,
      status: 403,
      reason: 'scope_unknown',
    });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('shares the unknown-kid cooldown across verifiers', async () => {
    const fetchMock = stubKeySetFetch(() => [h.sts.jwk]);
    const stranger = await createIssuer(STS_ISSUER);
    const first = stsVerifier();
    const second = stsVerifier();
    expect(await verifyOn(first, h.sts)).toMatchObject({ ok: true });
    expect(await verifyOn(first, stranger)).toMatchObject({ status: 401, reason: 'unknown_kid' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    advance(60_000);
    expect(await verifyOn(second, stranger)).toMatchObject({ status: 401, reason: 'unknown_kid' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('starts a separate cache under a replaced global fetch', async () => {
    const before = stubKeySetFetch(() => [h.sts.jwk]);
    expect(await verifyOn(stsVerifier(), h.sts)).toMatchObject({ ok: true });
    const after = stubKeySetFetch(() => []);
    expect(await verifyOn(stsVerifier(), h.sts)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'unknown_kid',
    });
    expect(before).toHaveBeenCalledOnce();
    expect(after).toHaveBeenCalledOnce();
  });
});

describe('canonical key-set headers and kid prefixes', () => {
  it('derives the lowercase receiver headers from the canonical sts-contracts headers', () => {
    expect(KEY_SET_OLDEST_AGE_HEADER).toBe(UTS_JWKS_OLDEST_AGE_HEADER.toLowerCase());
    expect(KEY_SET_OLDEST_READ_AT_HEADER).toBe(UTS_JWKS_OLDEST_READ_AT_HEADER.toLowerCase());
    expect(KEY_SET_INCOMPLETE_SIGNERS_HEADER).toBe(
      UTS_JWKS_INCOMPLETE_SIGNERS_HEADER.toLowerCase()
    );
  });

  it('re-exports the canonical key-id prefixes', () => {
    expect(UTS_TOKEN_KID_PREFIX).toBe(CanonicalUtsTokenKidPrefix);
    expect(UTS_FEED_KID_PREFIX).toBe(CanonicalUtsFeedKidPrefix);
  });

  it('parses incomplete-signers headers and refuses malformed values', async () => {
    const source = (incomplete: string) =>
      httpJwksSource('https://uts.test', async () =>
        Response.json(
          { keys: [] },
          {
            headers: {
              age: '0',
              [KEY_SET_OLDEST_AGE_HEADER]: '0',
              [KEY_SET_INCOMPLETE_SIGNERS_HEADER]: incomplete,
            },
          }
        )
      );
    expect(await source('7, 3, 7')(AbortSignal.timeout(1000))).toMatchObject({
      incompleteSigners: [3, 7],
    });
    await expect(source('16')(AbortSignal.timeout(1000))).rejects.toThrow(
      'malformed kilo-key-set-incomplete-signers header'
    );
  });
});

describe('incomplete signers', () => {
  it('keeps the working cached set when a degraded answer carries no feed keys', async () => {
    expect(
      await h.verifier.verify(
        bearer(await sign(h.uts, utsClaims())),
        { issuer: 'uts', scope: SCOPE },
        h.ctx
      )
    ).toMatchObject({ ok: true });
    // A later answer lists token keys only: it must not replace the set that verifies both kinds.
    h.utsJwks.keys = [h.uts.jwk];
    advance(JWKS_TTL_MS);
    expect(
      await h.verifier.verify(
        bearer(await sign(h.uts, utsClaims())),
        { issuer: 'uts', scope: SCOPE },
        h.ctx
      )
    ).toMatchObject({ ok: true });
  });

  it('answers a kid of an incomplete signer as retryable, and a complete signer as unknown', async () => {
    h.utsJwks.incompleteSigners = [3];
    const incomplete = await createIssuer(UTS_ISSUER, 'uts-token-03-');
    const complete = await createIssuer(UTS_ISSUER, 'uts-token-05-');
    const result = await h.verifier.verify(
      bearer(await sign(incomplete, utsClaims())),
      { issuer: 'uts', scope: SCOPE },
      h.ctx
    );
    expect(result).toMatchObject({ ok: false, status: 503, reason: 'jwks_unavailable' });
    const absent = await h.verifier.verify(
      bearer(await sign(complete, utsClaims())),
      { issuer: 'uts', scope: SCOPE },
      h.ctx
    );
    expect(absent).toMatchObject({ ok: false, status: 401, reason: 'unknown_kid' });
  });
});
