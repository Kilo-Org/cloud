import { randomUUID } from 'node:crypto';
import { type DPOP_ALGORITHMS, DPOP_HEADER_TYPE } from '@kilocode/verify';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';

export type DpopAlg = (typeof DPOP_ALGORITHMS)[number];

/** A DPoP key: its RFC 7638 thumbprint and fresh proofs for the issuer's endpoints. */
export type DpopKey = {
  jkt: string;
  proof: (path?: string) => Promise<string>;
};

export async function dpopKey({
  issuer,
  alg = 'EdDSA',
}: {
  issuer: string;
  alg?: DpopAlg;
}): Promise<DpopKey> {
  const { publicKey, privateKey } = await generateKeyPair(alg, { extractable: true });
  const jwk = await exportJWK(publicKey);
  return {
    jkt: await calculateJwkThumbprint(jwk, 'sha256'),
    proof: (path = '/token') =>
      new SignJWT({
        jti: randomUUID(),
        htm: 'POST',
        htu: `${issuer}${path}`,
        iat: Math.floor(Date.now() / 1000),
      })
        .setProtectedHeader({ alg, typ: DPOP_HEADER_TYPE, jwk })
        .sign(privateKey),
  };
}
