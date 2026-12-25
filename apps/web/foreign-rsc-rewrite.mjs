export const FOREIGN_RSC_SEC_FETCH_SITE_PATTERN = '(?:same-site|cross-site)';

export const FOREIGN_RSC_REWRITE = {
  source: '/:path*',
  has: [
    { type: 'header', key: 'rsc', value: '1' },
    { type: 'header', key: 'sec-fetch-site', value: FOREIGN_RSC_SEC_FETCH_SITE_PATTERN },
  ],
  destination: '/api/foreign-rsc',
};
