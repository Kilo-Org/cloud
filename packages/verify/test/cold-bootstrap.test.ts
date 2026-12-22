import { beforeEach, describe, expect, it } from 'vitest';
import type { Route } from '../src/index';
import {
  SCOPE,
  UTS_TOKEN_KID,
  bearer,
  createIssuer,
  harness,
  sign,
  stsClaims,
  utsClaims,
  type Harness,
} from './helpers';

// A cold UTS verifier starts one bootstrap call: it mints an STS service token for the feed
// Worker and reads both feed objects. A bearer that cannot be a token of the route must not buy
// that call; one that can must still fail closed with 503 while verification data is unavailable.

const route: Route = { issuer: 'uts', scope: SCOPE };
const stsRoute: Route = { issuer: 'sts', scope: SCOPE };

let h: Harness;
beforeEach(async () => {
  h = await harness({ bootstrap: true });
});

function expectNoFetch(target: Harness = h): void {
  expect(target.bootstrap.calls).toBe(0);
  expect(target.utsJwks.calls).toBe(0);
  expect(target.feed.calls).toBe(0);
  expect(target.stsJwks.calls).toBe(0);
}

function failVerificationSources(target: Harness): void {
  target.bootstrap.mode = 'fail';
  target.utsJwks.mode = 'fail';
  target.feed.mode = 'fail';
  target.stsJwks.mode = 'fail';
}

function compactToken(
  alg: 'EdDSA' | 'ML-DSA-87',
  kid: string,
  claims: Record<string, unknown>,
  signatureBytes: number
): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg, typ: 'at+jwt', kid });
  const payload = encode(claims);
  const signature = Buffer.alloc(signatureBytes, 7).toString('base64url');
  return `${header}.${payload}.${signature}`;
}

function signatureByteLength(token: string): number {
  const signature = token.split('.')[2] ?? '';
  return Buffer.from(signature, 'base64url').byteLength;
}

async function expectOfflineSignatureRejection(
  target: Harness,
  tokenRoute: Route,
  token: string
): Promise<void> {
  expect(await target.verifier.verify(bearer(token), tokenRoute, target.ctx)).toMatchObject({
    ok: false,
    status: 401,
    error: 'invalid_token',
    reason: 'signature',
  });
  expectNoFetch(target);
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

describe('offline ML-DSA-87 signature length checks', () => {
  const malformed = [0, 64, 4626, 4628];

  it('refuses malformed ML-DSA-87 signatures offline on the cold UTS bootstrap route', async () => {
    failVerificationSources(h);
    for (const bytes of malformed) {
      const token = compactToken('ML-DSA-87', h.uts.kid, utsClaims(), bytes);
      await expectOfflineSignatureRejection(h, route, token);
    }
  });

  it('refuses malformed ML-DSA-87 signatures offline on the cold UTS direct-JWKS route', async () => {
    const direct = await harness({ bootstrap: false });
    failVerificationSources(direct);
    for (const bytes of malformed) {
      const token = compactToken('ML-DSA-87', direct.uts.kid, utsClaims(), bytes);
      await expectOfflineSignatureRejection(direct, route, token);
    }
  });

  it('refuses malformed ML-DSA-87 signatures offline on the cold STS route', async () => {
    const sts = await harness();
    failVerificationSources(sts);
    for (const bytes of malformed) {
      const token = compactToken('ML-DSA-87', sts.sts.kid, stsClaims(), bytes);
      await expectOfflineSignatureRejection(sts, stsRoute, token);
    }
  });

  it('refuses off-by-one EdDSA signature lengths offline on every cold route', async () => {
    const direct = await harness({ bootstrap: false });
    const sts = await harness();
    failVerificationSources(h);
    failVerificationSources(direct);
    failVerificationSources(sts);
    const routes: Array<{
      target: Harness;
      tokenRoute: Route;
      kid: string;
      claims: Record<string, unknown>;
    }> = [
      { target: h, tokenRoute: route, kid: h.uts.kid, claims: utsClaims() },
      { target: direct, tokenRoute: route, kid: direct.uts.kid, claims: utsClaims() },
      { target: sts, tokenRoute: stsRoute, kid: sts.sts.kid, claims: stsClaims() },
    ];
    for (const bytes of [63, 65, 4627]) {
      for (const { target, tokenRoute, kid, claims } of routes) {
        const token = compactToken('EdDSA', kid, claims, bytes);
        await expectOfflineSignatureRejection(target, tokenRoute, token);
      }
    }
  });

  it('lets an exact 4627-byte ML-DSA-87 signature reach an unavailable UTS bootstrap', async () => {
    const modern = await createIssuer(h.uts.issuer, UTS_TOKEN_KID, 'ML-DSA-87');
    const token = await sign(modern, utsClaims());
    expect(signatureByteLength(token)).toBe(4627);
    h.bootstrap.mode = 'fail';
    expect(await h.verifier.verify(bearer(token), route, h.ctx)).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'bootstrap_unavailable',
    });
    expect(h.bootstrap.calls).toBe(1);
    expect(h.utsJwks.calls).toBe(0);
    expect(h.feed.calls).toBe(0);
  });

  it('lets an exact 4627-byte ML-DSA-87 signature reach unavailable JWKS sources', async () => {
    const direct = await harness({ bootstrap: false });
    const utsModern = await createIssuer(direct.uts.issuer, UTS_TOKEN_KID, 'ML-DSA-87');
    const utsToken = await sign(utsModern, utsClaims());
    expect(signatureByteLength(utsToken)).toBe(4627);
    direct.utsJwks.mode = 'fail';
    expect(await direct.verifier.verify(bearer(utsToken), route, direct.ctx)).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'jwks_unavailable',
    });
    expect(direct.utsJwks.calls).toBe(1);
    expect(direct.bootstrap.calls).toBe(0);
    expect(direct.feed.calls).toBe(0);

    const sts = await harness();
    const stsModern = await createIssuer(sts.sts.issuer, '', 'ML-DSA-87');
    const stsToken = await sign(stsModern, stsClaims());
    expect(signatureByteLength(stsToken)).toBe(4627);
    sts.stsJwks.mode = 'fail';
    expect(await sts.verifier.verify(bearer(stsToken), stsRoute, sts.ctx)).toMatchObject({
      ok: false,
      status: 503,
      error: 'temporarily_unavailable',
      reason: 'jwks_unavailable',
    });
    expect(sts.stsJwks.calls).toBe(1);
    expect(sts.utsJwks.calls).toBe(0);
    expect(sts.feed.calls).toBe(0);
  });

  it('verifies legitimately signed 4627-byte ML-DSA-87 tokens after one fetch', async () => {
    const modern = await createIssuer(h.uts.issuer, UTS_TOKEN_KID, 'ML-DSA-87');
    h.utsJwks.keys.push(modern.jwk);
    const utsToken = await sign(modern, utsClaims());
    expect(signatureByteLength(utsToken)).toBe(4627);
    expect(await h.verifier.verify(bearer(utsToken), route, h.ctx)).toMatchObject({
      ok: true,
      kid: modern.kid,
    });
    expect(h.bootstrap.calls).toBe(1);
    expect(h.utsJwks.calls).toBe(0);
    expect(h.feed.calls).toBe(0);

    const sts = await harness();
    const stsModern = await createIssuer(sts.sts.issuer, '', 'ML-DSA-87');
    sts.stsJwks.keys.push(stsModern.jwk);
    const stsToken = await sign(stsModern, stsClaims());
    expect(signatureByteLength(stsToken)).toBe(4627);
    expect(await sts.verifier.verify(bearer(stsToken), stsRoute, sts.ctx)).toMatchObject({
      ok: true,
    });
    expect(sts.stsJwks.calls).toBe(1);
    expect(sts.bootstrap.calls).toBe(0);
    expect(sts.utsJwks.calls).toBe(0);
    expect(sts.feed.calls).toBe(0);
  });
});
