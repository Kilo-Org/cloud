import { MAX_ENCODED_HEADER_LENGTH } from '@kilocode/verify';
import { describe, expect, it } from 'vitest';
import { isUtsBearer } from './bearer';

function encode(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function compact(header: unknown, payload: unknown = {}, signature = 'c2ln'): string {
  return `${encode(header)}.${encode(payload)}.${signature}`;
}

describe('isUtsBearer', () => {
  it('classifies valid RFC 9068 UTS headers as UTS', () => {
    expect(isUtsBearer(compact({ alg: 'EdDSA', typ: 'at+jwt' }))).toBe(true);
    expect(isUtsBearer(compact({ alg: 'EdDSA', typ: 'application/at+jwt' }))).toBe(true);
    expect(isUtsBearer(compact({ alg: 'EdDSA', typ: 'AT+JWT' }))).toBe(true);
    expect(isUtsBearer(compact({ alg: 'EdDSA', typ: 'Application/At+Jwt' }))).toBe(true);
    expect(isUtsBearer(compact({ alg: 'ML-DSA-87', typ: 'at+jwt' }))).toBe(true);
    expect(isUtsBearer(compact({ alg: 'ML-DSA-87', typ: 'application/at+jwt' }))).toBe(true);
  });

  it('classifies PAT, bot key, truncated, and delimiter-less intact UTS headers as UTS', () => {
    const header = encode({ alg: 'EdDSA', typ: 'at+jwt' });
    expect(isUtsBearer(`kilo_pat_${'a'.repeat(49)}`)).toBe(true);
    expect(isUtsBearer(`kilo_bot_${'a'.repeat(49)}`)).toBe(true);
    expect(isUtsBearer(`${header}.`)).toBe(true);
    expect(isUtsBearer(header)).toBe(true);
    expect(isUtsBearer(`${'a'.repeat(MAX_ENCODED_HEADER_LENGTH - 1)}.`)).toBe(false);
    expect(
      isUtsBearer(`${encode({ alg: 'EdDSA', typ: 'at+jwt', kid: 'k'.repeat(600) })}.x.y`)
    ).toBe(false);
  });

  it.each([
    ['HS256 with at+jwt', { alg: 'HS256', typ: 'at+jwt' }],
    ['alg none with at+jwt', { alg: 'none', typ: 'at+jwt' }],
    ['EdDSA with typ JWT', { alg: 'EdDSA', typ: 'JWT' }],
    ['EdDSA with mixed-case JWT', { alg: 'EdDSA', typ: 'jwt' }],
    ['EdDSA with missing typ', { alg: 'EdDSA' }],
    ['at+jwt with missing alg', { typ: 'at+jwt' }],
    ['ML-DSA-87 with typ JWT', { alg: 'ML-DSA-87', typ: 'JWT' }],
  ])('keeps %s on the legacy path', (_label, header) => {
    expect(isUtsBearer(compact(header))).toBe(false);
  });

  it.each([
    ['empty header', '.e30.c2ln'],
    ['malformed header', '!!.e30.c2ln'],
    ['invalid UTF-8 header', '_w.e30.c2ln'],
    ['oversized header segment', `${'a'.repeat(MAX_ENCODED_HEADER_LENGTH + 1)}.e30.c2ln`],
    ['opaque token', 'opaque-token'],
    ['empty token', ''],
  ])('keeps %s on the legacy path', (_label, token) => {
    expect(isUtsBearer(token)).toBe(false);
  });
});
