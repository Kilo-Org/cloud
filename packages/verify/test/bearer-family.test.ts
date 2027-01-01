import {
  BotKeyLookupResultSchema as CanonicalBotKeyLookupResultSchema,
  KeySetAgesSchema as CanonicalKeySetAgesSchema,
  NO_STORE_HEADERS as canonicalNoStoreHeaders,
  PatLookupResultSchema as CanonicalPatLookupResultSchema,
  bearerChallengeHeader as canonicalBearerChallengeHeader,
  patRecordScopes as canonicalPatRecordScopes,
} from '@kilocode/sts-contracts/service-names';
import { describe, expect, it } from 'vitest';
import {
  BotKeyLookupResultSchema,
  KeySetAgesSchema,
  MAX_ENCODED_HEADER_LENGTH,
  NO_STORE_HEADERS,
  PatLookupResultSchema,
  bearerChallengeHeader,
  classifyBearerFamily,
  decodeBase64UrlJsonSegment,
  isUtsProtectedHeader,
  patRecordScopes,
} from '../src/index';

const UTS_HEADER = { alg: 'EdDSA', typ: 'at+jwt' };
const LEGACY_HEADER = { alg: 'HS256', typ: 'JWT' };

function encode(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const UTS_HEADER_SEGMENT = encode(UTS_HEADER);

describe('decodeBase64UrlJsonSegment', () => {
  it('decodes a canonical base64url JSON segment', () => {
    expect(decodeBase64UrlJsonSegment(UTS_HEADER_SEGMENT)).toEqual(UTS_HEADER);
    expect(decodeBase64UrlJsonSegment('e30')).toEqual({});
  });

  it.each([
    ['an empty segment', ''],
    ['non-base64url characters', '!!'],
    ['padding', 'e30='],
    ['invalid UTF-8', '_w'],
    ['non-JSON bytes', 'bm90LWpzb24'],
  ])('returns null for %s', (_label, segment) => {
    expect(decodeBase64UrlJsonSegment(segment)).toBeNull();
  });
});

describe('isUtsProtectedHeader', () => {
  it('matches supported at+jwt headers', () => {
    expect(isUtsProtectedHeader(UTS_HEADER)).toBe(true);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 'application/at+jwt' })).toBe(true);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 'AT+JWT' })).toBe(true);
    expect(isUtsProtectedHeader({ alg: 'ML-DSA-87', typ: 'at+jwt' })).toBe(true);
    expect(isUtsProtectedHeader({ alg: 'ML-DSA-87', typ: 'Application/At+Jwt' })).toBe(true);
    expect(isUtsProtectedHeader({ alg: 'ML-DSA-87', typ: 'JWT' })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 'text/at+jwt' })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 'application/application/at+jwt' })).toBe(
      false
    );
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 'applicationtext/at+jwt' })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: ['at+jwt'] })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: { toString: () => 'at+jwt' } })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: 42 })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'none', typ: 'AT+JWT' })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: null })).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA', typ: true })).toBe(false);
    expect(isUtsProtectedHeader(LEGACY_HEADER)).toBe(false);
    expect(isUtsProtectedHeader({ alg: 'EdDSA' })).toBe(false);
    expect(isUtsProtectedHeader({ typ: 'at+jwt' })).toBe(false);
    expect(isUtsProtectedHeader(null)).toBe(false);
    expect(isUtsProtectedHeader(undefined)).toBe(false);
  });
});

describe('canonical verification contracts', () => {
  it('shares the strict key-set ages schema with sts-contracts', () => {
    expect(KeySetAgesSchema).toBe(CanonicalKeySetAgesSchema);
    expect(KeySetAgesSchema.safeParse({ newest: 1, oldest: 2 }).success).toBe(true);
    expect(KeySetAgesSchema.safeParse({ newest: 2, oldest: 1 }).success).toBe(false);
    expect(KeySetAgesSchema.safeParse({ newest: -1, oldest: 0 }).success).toBe(false);
    expect(KeySetAgesSchema.safeParse({ newest: 0.5, oldest: 1 }).success).toBe(false);
    expect(KeySetAgesSchema.safeParse({ newest: 0, oldest: 1, extra: true }).success).toBe(false);
  });

  it('shares the canonical credential lookup schemas and scope helper by reference', () => {
    expect(PatLookupResultSchema).toBe(CanonicalPatLookupResultSchema);
    expect(BotKeyLookupResultSchema).toBe(CanonicalBotKeyLookupResultSchema);
    expect(patRecordScopes).toBe(canonicalPatRecordScopes);
  });

  it('shares the canonical no-store headers and authentication challenge formatter', () => {
    expect(NO_STORE_HEADERS).toBe(canonicalNoStoreHeaders);
    expect(bearerChallengeHeader).toBe(canonicalBearerChallengeHeader);
    const scheme = 'Bearer';
    expect(bearerChallengeHeader({ resourceMetadataUrl: 'https://example.test/resource' })).toBe(
      `${scheme} resource_metadata="https://example.test/resource"`
    );
    expect(bearerChallengeHeader({ error: 'invalid_token', scope: 'kilo:read' })).toBe(
      `${scheme} error="invalid_token", scope="kilo:read"`
    );
  });
});

describe('classifyBearerFamily', () => {
  it('routes both long-lived UTS prefixes to the UTS verifier', () => {
    expect(classifyBearerFamily(`kilo_pat_${'a'.repeat(49)}`)).toBe('uts');
    expect(classifyBearerFamily(`kilo_bot_${'a'.repeat(49)}`)).toBe('uts');
    expect(classifyBearerFamily('kilo_pat_')).toBe('uts');
    expect(classifyBearerFamily('kilo_bot_')).toBe('uts');
  });

  it('routes a compact EdDSA at+jwt bearer to the UTS verifier and others to legacy', () => {
    expect(classifyBearerFamily(`${UTS_HEADER_SEGMENT}.e30.c2ln`)).toBe('uts');
    expect(classifyBearerFamily(`${encode(LEGACY_HEADER)}.e30.c2ln`)).toBe('legacy');
    expect(classifyBearerFamily(`${encode({ alg: 'EdDSA', typ: 'JWT' })}.e30.c2ln`)).toBe('legacy');
    expect(classifyBearerFamily(`${encode({ alg: 'EdDSA', typ: 'text/at+jwt' })}.e30.c2ln`)).toBe(
      'legacy'
    );
    expect(classifyBearerFamily(`${encode({ alg: 'EdDSA', typ: ['at+jwt'] })}.e30.c2ln`)).toBe(
      'legacy'
    );
    expect(classifyBearerFamily('opaque-token')).toBe('legacy');
    expect(classifyBearerFamily('')).toBe('legacy');
  });

  it('keeps truncated and delimiter-less UTS headers on the UTS path', () => {
    expect(classifyBearerFamily(`${UTS_HEADER_SEGMENT}.`)).toBe('uts');
    expect(classifyBearerFamily(UTS_HEADER_SEGMENT)).toBe('uts');
  });

  it('rejects empty, malformed, oversized, and invalid-UTF-8 headers as legacy', () => {
    expect(classifyBearerFamily('.e30.c2ln')).toBe('legacy');
    expect(classifyBearerFamily('!!.e30.c2ln')).toBe('legacy');
    expect(classifyBearerFamily(`${'a'.repeat(MAX_ENCODED_HEADER_LENGTH + 1)}.e30.c2ln`)).toBe(
      'legacy'
    );
    expect(
      classifyBearerFamily(`${encode({ ...UTS_HEADER, kid: 'k'.repeat(600) })}.e30.c2ln`)
    ).toBe('legacy');
    expect(classifyBearerFamily('_w.e30.c2ln')).toBe('legacy');
    expect(classifyBearerFamily(`${UTS_HEADER_SEGMENT}.e30.c2ln`)).toBe('uts');
    expect(classifyBearerFamily('_w.e30.c2ln')).toBe('legacy');
  });

  it('reuses a pre-parsed header without re-decoding the segment', () => {
    const token = `${UTS_HEADER_SEGMENT}.e30.c2ln`;
    // A pre-parsed header wins over the segment when the segment is intentionally unparseable.
    expect(classifyBearerFamily('not-base64url.e30.c2ln', UTS_HEADER)).toBe('uts');
    expect(classifyBearerFamily(token, UTS_HEADER)).toBe('uts');
    expect(classifyBearerFamily(token, LEGACY_HEADER)).toBe('legacy');
    // A null pre-parsed header falls back to decoding the protected header segment.
    expect(classifyBearerFamily(token, null)).toBe('uts');
  });

  it('still checks prefixes and the header bound when a header is supplied', () => {
    expect(classifyBearerFamily('kilo_pat_anything', LEGACY_HEADER)).toBe('uts');
    expect(classifyBearerFamily('kilo_bot_anything', LEGACY_HEADER)).toBe('uts');
    expect(
      classifyBearerFamily(`${'a'.repeat(MAX_ENCODED_HEADER_LENGTH + 1)}.e30.c2ln`, UTS_HEADER)
    ).toBe('legacy');
    expect(classifyBearerFamily('.e30.c2ln', UTS_HEADER)).toBe('legacy');
  });
});
