import { describe, expect, jest, test } from '@jest/globals';
import { createPatString } from '@kilocode/verify';
import { kiloApiBearerFamily, prewarmsFeedToken } from './kilo-api-bearer-family';

function compact(header: Record<string, unknown>, payload: unknown = { sub: 'user' }): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode(header)}.${encode(payload)}.c2lnbmF0dXJl`;
}

const ACCESS_TOKEN_HEADER = { alg: 'EdDSA', typ: 'at+jwt', kid: 'k' };

describe('the kilo-api bearer policy', () => {
  test('the policy module loads no verifier, feed or STS client code', async () => {
    await jest.isolateModulesAsync(async () => {
      // The scope table itself now lives in `@kilocode/uts-contracts`, a plain contract module,
      // so the policy module loads it by design. Everything that could reach a verifier,
      // feed or STS client stays out of the graph.
      for (const name of [
        '@kilocode/verify',
        '@kilocode/service-token-client',
        '@kilocode/web-shared/lib/user/kilo-api-uts-transport',
      ]) {
        jest.doMock(name, () => {
          throw new Error(`${name} loaded`);
        });
      }
      const policy = await import('./kilo-api-bearer');
      expect(policy.KILO_API_RESOURCE_METADATA_PATH).toBe(
        '/.well-known/oauth-protected-resource'
      );
      expect(policy.KILO_API_UTS_SCOPES.profileRead).toBe('kilo-api:profile.read');
    });
  });
});

describe('kiloApiBearerFamily', () => {
  test('a PAT is UTS', () => {
    expect(kiloApiBearerFamily(createPatString())).toBe('uts');
  });

  test('an EdDSA access token is UTS', () => {
    expect(kiloApiBearerFamily(compact(ACCESS_TOKEN_HEADER))).toBe('uts');
  });

  test('only the header decides: a malformed rest still goes to the UTS verifier', () => {
    const header = compact({ alg: 'EdDSA', typ: 'at+jwt' }).split('.')[0];
    expect(kiloApiBearerFamily(`${header}.`)).toBe('uts');
  });

  test('a delimiter-less access token is UTS, so no dual mode falls back to legacy', () => {
    const header = compact({ alg: 'EdDSA', typ: 'at+jwt' }).split('.')[0];
    expect(kiloApiBearerFamily(header)).toBe('uts');
  });

  test.each([
    ['HS256 legacy token', compact({ alg: 'HS256', typ: 'JWT' })],
    ['EdDSA without the access-token type', compact({ alg: 'EdDSA', typ: 'JWT' })],
    ['at+jwt under another algorithm', compact({ alg: 'HS256', typ: 'at+jwt' })],
    ['an undecodable header', 'not-json.payload.signature'],
    ['an empty header', '.payload.signature'],
    [
      'a header past the read bound',
      compact({ alg: 'EdDSA', typ: 'at+jwt', kid: 'k'.repeat(600) }),
    ],
    ['an opaque string', 'opaque-token'],
  ])('%s is legacy', (_label, token) => {
    expect(kiloApiBearerFamily(token)).toBe('legacy');
  });

  test('classifying a bearer loads no verifier', async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('@kilocode/verify', () => {
        throw new Error('verifier loaded');
      });
      const family = await import('./kilo-api-bearer-family');
      expect(family.kiloApiBearerFamily(createPatString())).toBe('uts');
      expect(family.kiloApiBearerFamily('opaque-token')).toBe('legacy');
    });
  });
});

describe('prewarmsFeedToken', () => {
  test('a compact access token without an actor starts the feed-token read', () => {
    expect(prewarmsFeedToken(compact(ACCESS_TOKEN_HEADER))).toBe(true);
  });

  test.each([
    ['a PAT', createPatString()],
    ['a delegated token', compact(ACCESS_TOKEN_HEADER, { sub: 'user', act: { sub: 'kilo-mcp' } })],
    ['a token with two segments', compact(ACCESS_TOKEN_HEADER).split('.').slice(0, 2).join('.')],
    ['a token with four segments', `${compact(ACCESS_TOKEN_HEADER)}.extra`],
    ['an undecodable payload', `${compact(ACCESS_TOKEN_HEADER).split('.')[0]}.not-json.c2ln`],
    ['a payload that is not an object', compact(ACCESS_TOKEN_HEADER, 'sub')],
    ['a token past the verifier bound', compact(ACCESS_TOKEN_HEADER, { pad: 'x'.repeat(9_000) })],
  ])('%s starts none', (_label, token) => {
    expect(prewarmsFeedToken(token)).toBe(false);
  });
});
