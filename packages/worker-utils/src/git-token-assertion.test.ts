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
    const { alg: _omitted, ...algLess } = jwk;
    for (const value of [
      JSON.stringify({ ...jwk, crv: 'P-256' }),
      JSON.stringify({ ...jwk, x: String(jwk.x).slice(0, 63) }),
      JSON.stringify(algLess),
      JSON.stringify({ ...jwk, alg: 'EdDSA' }),
      JSON.stringify({ ...jwk, kty: 'OKP', crv: 'Ed25519' }),
    ]) {
      await expect(readGitAssertionSigningKey(value)).rejects.toThrow();
    }
  });
});

const VALID_P384_JWK = {
  kty: 'EC',
  crv: 'P-384',
  alg: 'ES384',
  kid: 'p384-valid',
  use: 'sig',
  x: 'tXv63u1mays9-Q7cXhSmcTwXktnGAw0Us4vvIf4K0--oi1Jm53bEnVGTv5yXvzOW',
  y: 'kZ7Ky_J1h02fUR_31T7p8W6_LlcrB_q39bvkI5Ox7XHZ0zJHmMbdqW2psp1XEMDp',
} as const;

const VALID_ED25519_JWK = {
  kty: 'OKP',
  crv: 'Ed25519',
  kid: 'ed25519-valid',
  x: 'lJQ-LkzsFXpl7sLejgb7U-FDWMzSjcXQI5NlzZgBG2A',
} as const;

const VALID_ED25519_EXPLICIT_ALG_JWK = {
  ...VALID_ED25519_JWK,
  alg: 'EdDSA',
  kid: 'ed25519-explicit-alg',
} as const;

const OFF_CURVE_P384_JWK = {
  kty: 'EC',
  crv: 'P-384',
  alg: 'ES384',
  kid: 'p384-off-curve',
  // Both coordinates are 48 zero bytes: structurally valid base64url, but not on P-384.
  x: 'A'.repeat(64),
  y: 'A'.repeat(64),
} as const;

describe('readGitAssertionVerifyingKeys', () => {
  it('loads valid P-384 and Ed25519 keys with their algorithms', async () => {
    const keys = await readGitAssertionVerifyingKeys(
      JSON.stringify({
        keys: [VALID_P384_JWK, VALID_ED25519_JWK, VALID_ED25519_EXPLICIT_ALG_JWK],
      })
    );

    expect([...keys.keys()]).toEqual(['p384-valid', 'ed25519-valid', 'ed25519-explicit-alg']);
    expect(keys.get('p384-valid')?.alg).toBe('ES384');
    expect(keys.get('ed25519-valid')?.alg).toBe('EdDSA');
    expect(keys.get('ed25519-explicit-alg')?.alg).toBe('EdDSA');
  });

  it.each([
    ['P-384 without use', { ...VALID_P384_JWK, kid: 'p384-no-use', use: undefined }, 'ES384'],
    [
      'Ed25519 with use and omitted alg',
      { ...VALID_ED25519_JWK, kid: 'ed25519-use-sig', use: 'sig' },
      'EdDSA',
    ],
    [
      'Ed25519 with use and explicit alg',
      { ...VALID_ED25519_EXPLICIT_ALG_JWK, kid: 'ed25519-use-sig-explicit', use: 'sig' },
      'EdDSA',
    ],
  ] as const)('accepts %s', async (_label, jwk, expectedAlg) => {
    const keys = await readGitAssertionVerifyingKeys(JSON.stringify({ keys: [jwk] }));

    expect(keys.get(jwk.kid)?.alg).toBe(expectedAlg);
    expect(keys.get(jwk.kid)?.key).toBeInstanceOf(CryptoKey);
  });

  it.each([
    ['P-384 with use and omitted alg', { ...VALID_P384_JWK, kid: 'p384-no-alg', alg: undefined }],
    [
      'P-384 with omitted use and alg',
      { ...VALID_P384_JWK, kid: 'p384-no-use-or-alg', alg: undefined, use: undefined },
    ],
    ['P-384 with EdDSA alg', { ...VALID_P384_JWK, kid: 'p384-wrong-alg', alg: 'EdDSA' }],
    ['Ed25519 with ES384 alg', { ...VALID_ED25519_JWK, kid: 'ed-wrong-alg', alg: 'ES384' }],
  ] as const)('rejects %s', async (_label, jwk) => {
    await expect(readGitAssertionVerifyingKeys(JSON.stringify({ keys: [jwk] }))).rejects.toThrow();
  });

  it.each([
    ['enc', 'enc'],
    ['empty string', ''],
    ['verify', 'verify'],
    ['null', null],
  ] as const)('rejects non-signature use %s on both key types', async (_label, use) => {
    const invalidP384 = { ...VALID_P384_JWK, kid: 'p384-bad-use', use };
    const invalidEd25519 = { ...VALID_ED25519_JWK, kid: 'ed-bad-use', use };
    const invalidEd25519Explicit = {
      ...VALID_ED25519_EXPLICIT_ALG_JWK,
      kid: 'ed-bad-use-alg',
      use,
    };

    for (const jwk of [invalidP384, invalidEd25519, invalidEd25519Explicit]) {
      await expect(
        readGitAssertionVerifyingKeys(JSON.stringify({ keys: [jwk] }))
      ).rejects.toThrow();
    }
  });

  it.each([
    ['before a valid Ed25519 key', (invalid: object) => [invalid, VALID_ED25519_JWK]],
    ['after a valid Ed25519 key', (invalid: object) => [VALID_ED25519_JWK, invalid]],
    ['before a valid P-384 key', (invalid: object) => [invalid, VALID_P384_JWK]],
    ['after a valid P-384 key', (invalid: object) => [VALID_P384_JWK, invalid]],
  ])('fails closed when a non-signature use key appears %s', async (_position, arrange) => {
    for (const invalid of [
      { ...VALID_P384_JWK, kid: 'p384-enc', use: 'enc' },
      { ...VALID_ED25519_JWK, kid: 'ed-enc', use: 'enc' },
      { ...VALID_ED25519_EXPLICIT_ALG_JWK, kid: 'ed-explicit-enc', use: 'enc' },
    ]) {
      await expect(
        readGitAssertionVerifyingKeys(JSON.stringify({ keys: arrange(invalid) }))
      ).rejects.toThrow();
    }
  });

  it('rejects a P-384 key whose public point is off the curve', async () => {
    await expect(
      readGitAssertionVerifyingKeys(JSON.stringify({ keys: [OFF_CURVE_P384_JWK] }))
    ).rejects.toThrow();
  });

  it.each([
    ['before a valid Ed25519 key', [OFF_CURVE_P384_JWK, VALID_ED25519_JWK]],
    ['after a valid Ed25519 key', [VALID_ED25519_JWK, OFF_CURVE_P384_JWK]],
    ['before a valid P-384 key', [OFF_CURVE_P384_JWK, VALID_P384_JWK]],
    ['after a valid P-384 key', [VALID_P384_JWK, OFF_CURVE_P384_JWK]],
  ])('fails closed when an off-curve P-384 key appears %s', async (_position, keys) => {
    await expect(readGitAssertionVerifyingKeys(JSON.stringify({ keys }))).rejects.toThrow();
  });
});
