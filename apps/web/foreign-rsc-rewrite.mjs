export const FOREIGN_RSC_SEC_FETCH_SITES = Object.freeze(['same-site', 'cross-site']);

export const FOREIGN_RSC_SEC_FETCH_SITE_PATTERN = `(?:${FOREIGN_RSC_SEC_FETCH_SITES.join('|')})`;

export const FOREIGN_RSC_RESPONSE_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  Vary: 'RSC, Sec-Fetch-Site, Referer',
});

export const FOREIGN_RSC_REWRITE = {
  source: '/:path*',
  has: [
    { type: 'header', key: 'rsc', value: '1' },
    { type: 'header', key: 'sec-fetch-site', value: FOREIGN_RSC_SEC_FETCH_SITE_PATTERN },
  ],
  destination: '/api/foreign-rsc',
};
