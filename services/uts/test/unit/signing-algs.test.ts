import { ACCESS_TOKEN_ALGORITHMS } from '@kilocode/sts-contracts';
import { UtsPublicJwkSchema } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import {
  UTS_ID_TOKEN_SIGNING_ALGS,
  UTS_SIGNING_ALGS,
  isIdTokenSigningAlg,
  isUtsSigningAlg,
} from '../../src/keys/ed25519';
import { openIdProviderMetadata } from '../../src/metadata/authorization-server';

describe('UTS signing algorithms', () => {
  it('uses the canonical access-token allowlist as the single source of truth', () => {
    expect(UTS_SIGNING_ALGS).toBe(ACCESS_TOKEN_ALGORITHMS);
  });

  it('covers every published key algorithm for ID Tokens, and all but ES384 for access tokens', () => {
    const published = UtsPublicJwkSchema.options.map(option => option.shape.alg.value);
    expect([...UTS_ID_TOKEN_SIGNING_ALGS].sort()).toEqual([...published].sort());
    expect([...UTS_SIGNING_ALGS, 'ES384'].sort()).toEqual([...published].sort());
    expect(isIdTokenSigningAlg('ES384')).toBe(true);
    expect(isIdTokenSigningAlg('RS256')).toBe(false);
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
      'ES384',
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
    // The first value is the default a client library picks.
    expect(initial.id_token_signing_alg_values_supported).toEqual(['ML-DSA-87', 'ES384', 'EdDSA']);

    initial.id_token_signing_alg_values_supported.push('none');
    initial.id_token_signing_alg_values_supported.splice(0, 1);

    expect(isIdTokenSigningAlg('none')).toBe(false);
    expect(metadata().id_token_signing_alg_values_supported).toEqual([
      'ML-DSA-87',
      'ES384',
      'EdDSA',
    ]);
  });
});
