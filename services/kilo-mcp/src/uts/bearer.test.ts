import { MAX_AUTHORIZATION_LENGTH, MAX_ENCODED_HEADER_LENGTH } from '@kilocode/verify';
import { describe, expect, it } from 'vitest';
import { isUtsBearer, utsTokenScope } from './bearer';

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

describe('utsTokenScope', () => {
  const header = { alg: 'EdDSA', typ: 'at+jwt' };

  it('reads an unverified scope from a valid UTS compact JWS', () => {
    expect(utsTokenScope(compact(header, { scope: 'catalog:read' }))).toBe('catalog:read');
    expect(
      utsTokenScope(compact({ alg: 'ML-DSA-87', typ: 'APPLICATION/AT+JWT' }, { scope: 's' }))
    ).toBe('s');
  });

  it('rejects non-UTS headers and non-strings', () => {
    expect(utsTokenScope(compact({ alg: 'HS256', typ: 'at+jwt' }, { scope: 's' }))).toBeNull();
    expect(utsTokenScope(compact({ alg: 'EdDSA', typ: 'JWT' }, { scope: 's' }))).toBeNull();
    expect(utsTokenScope(compact({ typ: 'at+jwt' }, { scope: 's' }))).toBeNull();
    expect(utsTokenScope(compact(header, { scope: 42 }))).toBeNull();
    expect(utsTokenScope(compact(header, {}))).toBeNull();
    expect(utsTokenScope(`${encode(header)}.${encode({ scope: 's' })}`)).toBeNull();
  });

  it('enforces the authorization length bound and the header bound', () => {
    const payload = encode({ scope: 's' });
    const valid = `${encode(header)}.${payload}.c2ln`;
    expect(
      utsTokenScope(`${valid.slice(0, -4)}${'a'.repeat(MAX_AUTHORIZATION_LENGTH)}`)
    ).toBeNull();
    expect(
      utsTokenScope(
        compact({ ...header, kid: 'k'.repeat(MAX_ENCODED_HEADER_LENGTH) }, { scope: 's' })
      )
    ).toBeNull();
  });
});
