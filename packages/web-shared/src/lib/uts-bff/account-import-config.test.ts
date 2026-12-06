import { webAccountCopyEnabled } from './account-import-config';

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

it('cannot serve the production browser cutover without enabling copy, but can copy before cutover', () => {
  expect(webAccountCopyEnabled(production)).toBe(false);
  expect(webAccountCopyEnabled({ ...production, UTS_WEB_ACCOUNT_COPY: 'on' })).toBe(true);
  expect(webAccountCopyEnabled({ ...production, UTS_BROWSER_SESSIONS: 'on' })).toBe(true);
  expect(
    webAccountCopyEnabled({
      ...production,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      UTS_BROWSER_SESSIONS: 'on',
    })
  ).toBe(false);
});
