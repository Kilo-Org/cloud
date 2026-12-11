import { beforeEach, describe, expect, it } from 'vitest';
import type { Route } from '../src/index';
import { SCOPE, bearer, harness, sign, stsClaims, utsClaims, type Harness } from './helpers';

// A cold UTS verifier starts one bootstrap call: it mints an STS service token for the feed
// Worker and reads both feed objects. A bearer that cannot be a token of the route must not buy
// that call; one that can must still fail closed with 503 while verification data is unavailable.

const route: Route = { issuer: 'uts', scope: SCOPE };

let h: Harness;
beforeEach(async () => {
  h = await harness({ bootstrap: true });
});

function expectNoFetch(): void {
  expect(h.bootstrap.calls).toBe(0);
  expect(h.utsJwks.calls).toBe(0);
  expect(h.feed.calls).toBe(0);
}

describe('offline bearer checks before the cold UTS bootstrap', () => {
  it('refuses a bearer that is not a compact JWS without a fetch', async () => {
    expect(await h.verifier.verify(bearer('not.a.token.at.all'), route, h.ctx)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'malformed_token',
    });
    expectNoFetch();
  });

  it('refuses a token of the other route issuer without a fetch', async () => {
    const token = await sign(h.sts, stsClaims());
    expect(await h.verifier.verify(bearer(token), route, h.ctx)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'issuer_per_route',
    });
    expectNoFetch();
  });

  it('refuses a signed token under a feed kid without a fetch', async () => {
    const token = await sign(h.feedSigner, utsClaims());
    expect(await h.verifier.verify(bearer(token), route, h.ctx)).toMatchObject({
      ok: false,
      status: 401,
      reason: 'not_token_key',
    });
    expectNoFetch();
  });

  it('refuses a structurally impossible Ed25519 signature length without a fetch', async () => {
    const token = await sign(h.uts, utsClaims());
    const [header, payload] = token.split('.');
    const shortSig = Buffer.alloc(32, 7).toString('base64url');
    expect(
      await h.verifier.verify(bearer(`${header}.${payload}.${shortSig}`), route, h.ctx)
    ).toMatchObject({
      ok: false,
      status: 401,
      reason: 'signature',
    });
    expectNoFetch();
  });

  it('refuses wrong algorithm, missing kid, wrong typ, and header extension without a fetch', async () => {
    const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const sig = Buffer.alloc(64, 1).toString('base64url');
    const cases: Array<[Record<string, unknown>, Record<string, unknown>, string]> = [
      [{ alg: 'HS256', typ: 'at+jwt', kid: h.uts.kid }, utsClaims(), 'algorithm'],
      [{ alg: 'EdDSA', typ: 'at+jwt' }, utsClaims(), 'kid_missing'],
      [{ alg: 'EdDSA', typ: 'JWT', kid: h.uts.kid }, utsClaims(), 'type'],
      [
        { alg: 'EdDSA', typ: 'at+jwt', kid: h.uts.kid, crit: ['exp'] },
        utsClaims(),
        'header_extension',
      ],
      [
        { alg: 'EdDSA', typ: 'at+jwt', kid: h.uts.kid },
        { ...utsClaims(), iss: 'https://other.example' },
        'issuer',
      ],
      [{ alg: 'EdDSA', typ: 'at+jwt', kid: 'sts-2026-01' }, utsClaims(), 'not_token_key'],
    ];
    for (const [hdr, claims, reason] of cases) {
      expect(
        await h.verifier.verify(bearer(`${encode(hdr)}.${encode(claims)}.${sig}`), route, h.ctx)
      ).toMatchObject({ ok: false, status: 401, reason });
      expectNoFetch();
    }
  });

  it('fails a plausible UTS token closed with 503 once the bootstrap is unavailable', async () => {
    h.bootstrap.mode = 'fail';
    const token = await sign(h.uts, utsClaims());
    expect(await h.verifier.verify(bearer(token), route, h.ctx)).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'bootstrap_unavailable',
    });
    expect(h.bootstrap.calls).toBe(1);
  });

  it('verifies a plausible UTS token after the one bootstrap call', async () => {
    const token = await sign(h.uts, utsClaims());
    expect(await h.verifier.verify(bearer(token), route, h.ctx)).toMatchObject({ ok: true });
    expect(h.bootstrap.calls).toBe(1);
  });
});
