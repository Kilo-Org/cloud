import { describe, expect, it } from 'vitest';
import { readGitAssertionVerifyingKeys } from './git-token-assertion';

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
