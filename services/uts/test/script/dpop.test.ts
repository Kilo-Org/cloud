import { DPOP_ALGORITHMS, DPOP_HEADER_TYPE } from '@kilocode/verify';
import { calculateJwkThumbprint, decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import { describe, expect, it } from 'vitest';
import { type DpopAlg, dpopKey } from '../../scripts/dpop';

const ISSUER = 'https://uts.example.test';

async function verify(proof: string, alg: DpopAlg) {
  const header = decodeProtectedHeader(proof);
  const jwk = header.jwk;
  expect(jwk).toBeDefined();
  expect(header.alg).toBe(alg);
  expect(header.typ).toBe(DPOP_HEADER_TYPE);
  const { payload } = await jwtVerify(proof, await importJWK(jwk!, alg));
  return { header, jwk: jwk!, payload };
}

describe('dpopKey', () => {
  it.each(DPOP_ALGORITHMS)('signs a verifiable proof with %s', async alg => {
    const key = await dpopKey({ issuer: ISSUER, alg });
    const proof = await key.proof();
    const { jwk, payload } = await verify(proof, alg);
    expect(key.jkt).toBe(await calculateJwkThumbprint(jwk, 'sha256'));
    expect(payload.htm).toBe('POST');
    expect(payload.htu).toBe(`${ISSUER}/token`);
    expect(Number.isInteger(payload.iat)).toBe(true);
    expect(typeof payload.jti).toBe('string');
  });

  it('defaults to EdDSA, uses the requested endpoint path, and mints a fresh jti', async () => {
    const key = await dpopKey({ issuer: ISSUER });
    const first = await verify(await key.proof('/introspect'), 'EdDSA');
    const second = await verify(await key.proof('/introspect'), 'EdDSA');
    expect(first.payload.htu).toBe(`${ISSUER}/introspect`);
    expect(first.payload.jti).not.toBe(second.payload.jti);
  });
});
