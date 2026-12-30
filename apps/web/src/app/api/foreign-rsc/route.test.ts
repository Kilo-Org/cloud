import {
  FOREIGN_RSC_REWRITE,
  FOREIGN_RSC_RESPONSE_HEADERS,
  FOREIGN_RSC_SEC_FETCH_SITE_PATTERN,
  FOREIGN_RSC_SEC_FETCH_SITES,
} from '../../../../foreign-rsc-rewrite.mjs';
import { GET, HEAD } from './route';

describe.each([
  ['GET', GET],
  ['HEAD', HEAD],
])('%s /api/foreign-rsc', (_method, handler) => {
  test('returns 204 with no body and no-store/vary headers', async () => {
    const response = handler();

    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe('');
    for (const [header, value] of Object.entries(FOREIGN_RSC_RESPONSE_HEADERS)) {
      expect(response.headers.get(header)).toBe(value);
    }
  });
});

test('shared Sec-Fetch-Site classification and response headers stay canonical', () => {
  expect(Object.isFrozen(FOREIGN_RSC_SEC_FETCH_SITES)).toBe(true);
  expect(FOREIGN_RSC_SEC_FETCH_SITES).toEqual(['same-site', 'cross-site']);
  expect(FOREIGN_RSC_SEC_FETCH_SITE_PATTERN).toBe('(?:same-site|cross-site)');

  const secFetchSite = new RegExp(FOREIGN_RSC_SEC_FETCH_SITE_PATTERN);
  for (const site of FOREIGN_RSC_SEC_FETCH_SITES) {
    expect(secFetchSite.test(site)).toBe(true);
  }
  expect(secFetchSite.test('same-origin')).toBe(false);
  expect(secFetchSite.test('none')).toBe(false);

  expect(Object.isFrozen(FOREIGN_RSC_RESPONSE_HEADERS)).toBe(true);
  expect(FOREIGN_RSC_RESPONSE_HEADERS).toEqual({
    'Cache-Control': 'no-store',
    Vary: 'RSC, Sec-Fetch-Site, Referer',
  });
});

test('rewrite targets the 204 route for cross-origin RSC requests only', () => {
  expect(FOREIGN_RSC_REWRITE.source).toBe('/:path*');
  expect(FOREIGN_RSC_REWRITE.destination).toBe('/api/foreign-rsc');
  expect(FOREIGN_RSC_REWRITE.has).toEqual([
    { type: 'header', key: 'rsc', value: '1' },
    { type: 'header', key: 'sec-fetch-site', value: FOREIGN_RSC_SEC_FETCH_SITE_PATTERN },
  ]);
});
