import { tokenKid, UTS_ID_TOKEN_JWT_TYPE } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { KeyLookup } from '../../src/account/bearer';
import type { UtsConfig } from '../../src/env';
import { verifyIdTokenHint } from '../../src/oauth/id-token-hint';

const issuer = 'https://uts.example';
const config = { endpoints: { issuer } } as UtsConfig;
const kid = tokenKid(0, 'A'.repeat(43));

function compactToken(header: Record<string, unknown>): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedPayload = Buffer.from(JSON.stringify({ iss: issuer, aud: 'kilo-web' })).toString(
    'base64url'
  );
  return `${encodedHeader}.${encodedPayload}.signature`;
}

describe('verifyIdTokenHint', () => {
  it.each([
    ['none', { alg: 'none', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['HS256', { alg: 'HS256', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['RS256', { alg: 'RS256', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['ES256', { alg: 'ES256', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['ML-DSA-65', { alg: 'ML-DSA-65', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['case-mismatched eddsa', { alg: 'eddsa', typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
    ['omitted', { typ: UTS_ID_TOKEN_JWT_TYPE, kid }],
  ])('rejects %s before looking up the key', async (_label, header) => {
    const keys = vi.fn(async (): Promise<KeyLookup> => ({ status: 'unknown' }));

    const result = await verifyIdTokenHint(compactToken(header), config, keys);

    expect(result).toEqual({ status: 'invalid' });
    expect(keys).not.toHaveBeenCalled();
  });

  it.each(['EdDSA', 'ML-DSA-87'] as const)(
    'looks up keys for recognized algorithm %s and classifies lookup outcomes',
    async alg => {
      const unknownKeys = vi.fn(async (): Promise<KeyLookup> => ({ status: 'unknown' }));
      await expect(
        verifyIdTokenHint(
          compactToken({ alg, typ: UTS_ID_TOKEN_JWT_TYPE, kid }),
          config,
          unknownKeys
        )
      ).resolves.toEqual({ status: 'retired' });
      expect(unknownKeys).toHaveBeenCalledExactlyOnceWith(kid);

      const unavailableKeys = vi.fn(async (): Promise<KeyLookup> => ({ status: 'unavailable' }));
      await expect(
        verifyIdTokenHint(
          compactToken({ alg, typ: UTS_ID_TOKEN_JWT_TYPE, kid }),
          config,
          unavailableKeys
        )
      ).resolves.toEqual({ status: 'unavailable' });
      expect(unavailableKeys).toHaveBeenCalledExactlyOnceWith(kid);

      const mismatchedKey = { alg: alg === 'EdDSA' ? 'ML-DSA-87' : 'EdDSA' } as never;
      const foundKeys = vi.fn(async (): Promise<KeyLookup> => ({
        status: 'found',
        key: mismatchedKey,
      }));
      await expect(
        verifyIdTokenHint(compactToken({ alg, typ: UTS_ID_TOKEN_JWT_TYPE, kid }), config, foundKeys)
      ).resolves.toEqual({ status: 'invalid' });
      expect(foundKeys).toHaveBeenCalledExactlyOnceWith(kid);
    }
  );
});
