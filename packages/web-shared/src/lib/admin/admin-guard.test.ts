import { describe, expect, test } from '@jest/globals';
import { admitStaff, isAppOriginRequest, type StaffAdmissionRequest } from './admin-guard';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { defineTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const WRITING_GET_ROUTE = '/admin/api/provider-metadata/download';
const READ_ROUTE = '/admin/api/read-only';

function staffRequest(overrides: Partial<StaffAdmissionRequest> = {}): StaffAdmissionRequest {
  const user = defineTestUser({ is_admin: true });
  return {
    user,
    primaryUser: user,
    credential: 'session',
    webSessionId: null,
    webSessionPepper: null,
    headers: new Headers({ 'sec-fetch-site': 'same-origin' }),
    surface: 'rest',
    route: WRITING_GET_ROUTE,
    method: 'GET',
    actionClass: 'platform_read',
    proof: { kind: 'bootstrap' },
    ...overrides,
  };
}

const originCases: Array<[string, Record<string, string>, boolean]> = [
  ['app Origin only', { origin: APP_URL }, true],
  [
    'app Origin with same-origin fetch metadata',
    { origin: APP_URL, 'sec-fetch-site': 'same-origin' },
    true,
  ],
  ['same-origin fetch metadata only', { 'sec-fetch-site': 'same-origin' }, true],
  ['cross-site fetch metadata', { 'sec-fetch-site': 'cross-site' }, false],
  ['same-site fetch metadata', { 'sec-fetch-site': 'same-site' }, false],
  ['none fetch metadata', { 'sec-fetch-site': 'none' }, false],
  ['missing headers', {}, false],
  ['foreign Origin', { origin: 'https://evil.example' }, false],
  ['opaque Origin', { origin: 'null' }, false],
  [
    'app Origin with cross-site fetch metadata',
    { origin: APP_URL, 'sec-fetch-site': 'cross-site' },
    false,
  ],
  [
    'app Origin with same-site fetch metadata',
    { origin: APP_URL, 'sec-fetch-site': 'same-site' },
    false,
  ],
  [
    'foreign Origin with same-origin fetch metadata',
    { origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' },
    false,
  ],
];

describe('isAppOriginRequest', () => {
  test.each(originCases)('%s -> %s', (_label, headers, expected) => {
    expect(isAppOriginRequest(new Headers(headers))).toBe(expected);
  });
});

const refusedWritingGetHeaders: Array<[string, Record<string, string>]> = [
  ['cross-site fetch metadata', { 'sec-fetch-site': 'cross-site' }],
  ['same-site fetch metadata', { 'sec-fetch-site': 'same-site' }],
  ['none fetch metadata', { 'sec-fetch-site': 'none' }],
  ['missing headers', {}],
  ['foreign Origin', { origin: 'https://evil.example' }],
  ['opaque Origin', { origin: 'null' }],
  [
    'contradictory app Origin and cross-site metadata',
    { origin: APP_URL, 'sec-fetch-site': 'cross-site' },
  ],
];

describe('admitStaff for writing admin GET routes', () => {
  test.each(refusedWritingGetHeaders)(
    'refuses %s on a listed writing GET route',
    async (_label, headers) => {
      const result = await admitStaff(
        staffRequest({
          headers: new Headers(headers),
          route: WRITING_GET_ROUTE,
        })
      );

      expect(result).toEqual({ ok: false, refusal: { kind: 'cross_origin' } });
    }
  );

  test('refuses a writing GET route with a trailing slash and no origin proof', async () => {
    const result = await admitStaff(
      staffRequest({
        headers: new Headers(),
        route: `${WRITING_GET_ROUTE}/`,
      })
    );

    expect(result).toEqual({ ok: false, refusal: { kind: 'cross_origin' } });
  });

  test('admits a same-origin writing GET route with a trailing slash', async () => {
    const result = await admitStaff(
      staffRequest({
        headers: new Headers({ 'sec-fetch-site': 'same-origin' }),
        route: `${WRITING_GET_ROUTE}/`,
      })
    );

    expect(result.ok).toBe(true);
  });

  test('treats a writing GET route as non-read-only for the fresh session check', async () => {
    const readOnlyValues: boolean[] = [];
    const result = await admitStaff(
      staffRequest({
        route: WRITING_GET_ROUTE,
        freshSession: async readOnly => {
          readOnlyValues.push(readOnly);
          return null;
        },
      })
    );

    expect(result.ok).toBe(true);
    expect(readOnlyValues).toEqual([false]);
  });

  test('keeps ordinary read-only GET routes exempt from origin proof', async () => {
    const readOnlyValues: boolean[] = [];
    const result = await admitStaff(
      staffRequest({
        headers: new Headers(),
        route: READ_ROUTE,
        freshSession: async readOnly => {
          readOnlyValues.push(readOnly);
          return null;
        },
      })
    );

    expect(result.ok).toBe(true);
    expect(readOnlyValues).toEqual([true]);
  });
});
