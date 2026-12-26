import {
  FOREIGN_RSC_REWRITE,
  FOREIGN_RSC_SEC_FETCH_SITE_PATTERN,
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
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('vary')).toBe('RSC, Sec-Fetch-Site, Referer');
  });
});

test('rewrite targets the 204 route for cross-origin RSC requests only', () => {
  expect(FOREIGN_RSC_REWRITE.source).toBe('/:path*');
  expect(FOREIGN_RSC_REWRITE.destination).toBe('/api/foreign-rsc');
  expect(FOREIGN_RSC_REWRITE.has).toEqual([
    { type: 'header', key: 'rsc', value: '1' },
    { type: 'header', key: 'sec-fetch-site', value: FOREIGN_RSC_SEC_FETCH_SITE_PATTERN },
  ]);

  const secFetchSite = new RegExp(FOREIGN_RSC_SEC_FETCH_SITE_PATTERN);
  expect(secFetchSite.test('same-site')).toBe(true);
  expect(secFetchSite.test('cross-site')).toBe(true);
  expect(secFetchSite.test('same-origin')).toBe(false);
  expect(secFetchSite.test('none')).toBe(false);
});
