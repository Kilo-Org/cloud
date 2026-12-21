import { exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  readGitAssertionSigningKey,
  readGitAssertionVerifyingKeys,
  sha256GitRequestBody,
  signGitUserAssertion,
  verifyGitUserAssertion,
  type GitAssertionVerifyingKeys,
} from './git-token-assertion';

const BINDING = { route: '/internal/gitlab/credentials', environment: 'development' } as const;
const ACTOR = { kiloUserId: 'user-1', organizationId: '6f1c1c9e-3b7a-4f7e-8a3c-1f2b3c4d5e6f' };
const BODY = new TextEncoder().encode('{"ref":"main"}');

async function eddsaFixture(kid = 'web-test-key') {
  const { privateKey } = await generateKeyPair('EdDSA', { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (jwk.x === undefined || jwk.d === undefined) throw new Error('no key material');
  return {
    kid,
    privateJson: JSON.stringify({ kty: 'OKP', crv: 'Ed25519', kid, x: jwk.x, d: jwk.d }),
    publicJwk: { kty: 'OKP', crv: 'Ed25519', kid, x: jwk.x },
    privateJwk: jwk,
  };
}

async function es384Fixture(kid = 'web-test-key-es384') {
  const { privateKey } = await generateKeyPair('ES384', { extractable: true });
  const jwk = await exportJWK(privateKey);
  if (jwk.x === undefined || jwk.y === undefined || jwk.d === undefined) {
    throw new Error('no key material');
  }
  return {
    kid,
    privateJson: JSON.stringify({
      kty: 'EC',
      crv: 'P-384',
      alg: 'ES384',
      kid,
      x: jwk.x,
      y: jwk.y,
      d: jwk.d,
    }),
    publicJwk: { kty: 'EC', crv: 'P-384', alg: 'ES384', kid, x: jwk.x, y: jwk.y },
    privateJwk: jwk,
  };
}

async function verifyKeys(publicJwk: object): Promise<GitAssertionVerifyingKeys> {
  return readGitAssertionVerifyingKeys(JSON.stringify({ keys: [publicJwk] }));
}

describe('git-token assertion signing keys', () => {
  it('signs and verifies an EdDSA assertion (regression)', async () => {
    const fixture = await eddsaFixture();
    const signing = await readGitAssertionSigningKey(fixture.privateJson);
    expect(signing.alg).toBe('EdDSA');
    const token = await signGitUserAssertion(signing, ACTOR, BINDING, BODY);
    const verified = await verifyGitUserAssertion(
      token,
      await verifyKeys(fixture.publicJwk),
      BINDING
    );
    expect(verified?.actor).toEqual(ACTOR);
    expect(verified?.bodyDigest).toBe(await sha256GitRequestBody(BODY));
  });

  it('signs and verifies an ES384 assertion with a P-384 key', async () => {
    const fixture = await es384Fixture();
    const signing = await readGitAssertionSigningKey(fixture.privateJson);
    expect(signing.alg).toBe('ES384');
    const token = await signGitUserAssertion(signing, ACTOR, BINDING, BODY);
    const verified = await verifyGitUserAssertion(
      token,
      await verifyKeys(fixture.publicJwk),
      BINDING
    );
    expect(verified?.actor).toEqual(ACTOR);
    expect(verified?.bodyDigest).toBe(await sha256GitRequestBody(BODY));
  });

  it('accepts both keys in one verifying JWKS', async () => {
    const ed = await eddsaFixture();
    const ec = await es384Fixture();
    const keys = await readGitAssertionVerifyingKeys(
      JSON.stringify({ keys: [ed.publicJwk, ec.publicJwk] })
    );
    const edToken = await signGitUserAssertion(
      await readGitAssertionSigningKey(ed.privateJson),
      ACTOR,
      BINDING,
      BODY
    );
    const ecToken = await signGitUserAssertion(
      await readGitAssertionSigningKey(ec.privateJson),
      ACTOR,
      BINDING,
      BODY
    );
    expect(await verifyGitUserAssertion(edToken, keys, BINDING)).not.toBeNull();
    expect(await verifyGitUserAssertion(ecToken, keys, BINDING)).not.toBeNull();
  });

  it('rejects a mismatched ES384 pair at verification', async () => {
    const fixture = await es384Fixture();
    const other = await es384Fixture(fixture.kid);
    const token = await signGitUserAssertion(
      await readGitAssertionSigningKey(fixture.privateJson),
      ACTOR,
      BINDING,
      BODY
    );
    await expect(
      verifyGitUserAssertion(token, await verifyKeys(other.publicJwk), BINDING)
    ).rejects.toThrow();
  });

  it('accepts an ES384 private key carrying use: sig', async () => {
    const fixture = await es384Fixture();
    const jwk = JSON.parse(fixture.privateJson) as Record<string, unknown>;
    const signing = await readGitAssertionSigningKey(JSON.stringify({ ...jwk, use: 'sig' }));
    expect(signing.alg).toBe('ES384');
  });

  it('rejects wrong-curve, short-coordinate and alg-less EC private keys', async () => {
    const fixture = await es384Fixture();
    const jwk = JSON.parse(fixture.privateJson) as Record<string, unknown>;
    for (const value of [
      JSON.stringify({ ...jwk, crv: 'P-256' }),
      JSON.stringify({ ...jwk, x: String(jwk.x).slice(0, 63) }),
      JSON.stringify({ ...jwk, alg: 'EdDSA' }),
      JSON.stringify({ ...jwk, kty: 'OKP', crv: 'Ed25519' }),
    ]) {
      await expect(readGitAssertionSigningKey(value)).rejects.toThrow();
    }
  });
});
