import { UtsPublicJwkSchema } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { UTS_SIGNING_ALGS, isUtsSigningAlg } from '../../src/keys/ed25519';
import { openIdProviderMetadata } from '../../src/metadata/authorization-server';

describe('UTS signing algorithms', () => {
  it('derives the exact allowlist from the public JWK schema without duplicates', () => {
    const fromSchema = UtsPublicJwkSchema.options.map(option => option.shape.alg.value);

    expect(UTS_SIGNING_ALGS).toEqual(['EdDSA', 'ML-DSA-87']);
    expect(UTS_SIGNING_ALGS).toEqual(fromSchema);
    expect(new Set(UTS_SIGNING_ALGS).size).toBe(UTS_SIGNING_ALGS.length);
  });

  it('accepts every allowlisted algorithm and rejects everything else', () => {
    for (const alg of UTS_SIGNING_ALGS) {
      expect(isUtsSigningAlg(alg)).toBe(true);
    }

    for (const alg of [
      '',
      ' ',
      'none',
      'HS256',
      'RS256',
      'ES256',
      'ML-DSA-65',
      'eddsa',
      'EdDSA ',
      ' EdDSA',
      'ml-dsa-87',
      'ML-DSA-87\n',
    ]) {
      expect(isUtsSigningAlg(alg)).toBe(false);
    }

    const nonStrings: unknown[] = [
      undefined,
      null,
      0,
      1,
      true,
      false,
      {},
      [],
      ['EdDSA'],
      { toString: () => 'EdDSA' },
      { valueOf: () => 'ML-DSA-87' },
      Symbol('EdDSA'),
    ];
    for (const value of nonStrings) {
      expect(isUtsSigningAlg(value)).toBe(false);
    }
  });

  it('publishes id_token_signing_alg_values_supported as a defensive copy', () => {
    const metadata = () =>
      openIdProviderMetadata(
        {
          endpoints: {
            issuer: 'https://uts.example',
            jwksUri: 'https://uts.example/.well-known/jwks.json',
          },
        } as never,
        { kind: 'ready', deps: { scopes: () => undefined } as never },
        { webClientReady: false, deviceServed: false, parServed: false }
      );

    const initial = metadata();
    expect(initial.id_token_signing_alg_values_supported).toEqual([...UTS_SIGNING_ALGS]);
    expect(initial.id_token_signing_alg_values_supported).not.toBe(UTS_SIGNING_ALGS);

    initial.id_token_signing_alg_values_supported.push('none');
    initial.id_token_signing_alg_values_supported.splice(0, 1);

    expect(UTS_SIGNING_ALGS).toEqual(['EdDSA', 'ML-DSA-87']);
    expect(isUtsSigningAlg('none')).toBe(false);
    expect(isUtsSigningAlg('EdDSA')).toBe(true);
    expect(metadata().id_token_signing_alg_values_supported).toEqual(['EdDSA', 'ML-DSA-87']);
  });
});
