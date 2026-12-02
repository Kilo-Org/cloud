// Contract fixture for the verifier that parses `/.well-known/jwks-snapshot` (Bouncer). It runs
// the actual signer and the actual key-version validation with ephemeral keys generated in memory,
// so the output carries no secret: only the pinned public coordinate and the public token JWK.
// The issue time is fixed and the consumer freezes its clock to it. From the repository root:
//   pnpm -w exec tsx services/sts/proof/jwks-snapshot-contract.ts
import { ACCESS_TOKEN_ALGORITHM, STS_ISSUERS } from '@kilocode/sts-contracts';
import { calculateJwkThumbprint, exportJWK, exportPKCS8, generateKeyPair } from 'jose';
import { EnvVarsSchema } from '../src/env';
import { signJwksSnapshot } from '../src/jwks-snapshot';
import type { TokenJwk } from '../src/tokens/key-ring';

/** A dotted version, the grammar the deployed setting already allows. */
const KEY_VERSION = '2026.11.v1';

/** Fixed issue time the consumer's own clock is frozen to. */
const ISSUED_AT = 1_796_000_000_000;

async function ed25519PublicCoordinate(pair: CryptoKeyPair): Promise<string> {
  const publicJwk = await exportJWK(pair.publicKey);
  const { x } = publicJwk;
  if (typeof x !== 'string') {
    throw new Error('an Ed25519 public key exported without its coordinate');
  }
  return x;
}

const version = EnvVarsSchema.shape.JWKS_SNAPSHOT_KEY_VERSION.parse(KEY_VERSION);
if (typeof version !== 'string') {
  throw new Error('the snapshot key version did not validate');
}

const signer = await generateKeyPair('EdDSA', { extractable: true });
const pin = await ed25519PublicCoordinate(signer);

const tokenPair = await generateKeyPair('EdDSA', { extractable: true });
const tokenCoordinate = await ed25519PublicCoordinate(tokenPair);
const tokenKey: TokenJwk = {
  kty: 'OKP',
  crv: 'Ed25519',
  x: tokenCoordinate,
  kid: await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: tokenCoordinate }),
  alg: ACCESS_TOKEN_ALGORITHM,
  use: 'sig',
};

const wire = await signJwksSnapshot({
  issuer: STS_ISSUERS.production,
  keyVersion: version,
  issuedAt: ISSUED_AT,
  keys: [tokenKey],
  signingKeyPkcs8: await exportPKCS8(signer.privateKey),
});
if (wire === null) {
  throw new Error('the snapshot signer refused a valid ephemeral key');
}

process.stdout.write(
  `${JSON.stringify({
    issuedAt: ISSUED_AT,
    pin,
    version,
    wire,
    jwks: { keys: [tokenKey] },
  })}\n`
);
