import { utsAccountImportDrain, webAccountCopyEnabled } from './account-import-config';

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

it('enables copying in registered production and local environments, but not unregistered Vercel environments', () => {
  expect(webAccountCopyEnabled(production)).toBe(true);
  expect(webAccountCopyEnabled({ NODE_ENV: 'development' })).toBe(true);
  expect(webAccountCopyEnabled({ NODE_ENV: 'test' })).toBe(true);
  expect(
    webAccountCopyEnabled({
      ...production,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
    })
  ).toBe(false);
});

it('selects the live drain scope in production and fails closed outside a serving deployment', () => {
  expect(utsAccountImportDrain(production)).toEqual({ mode: 'all' });
  expect(
    utsAccountImportDrain({ ...production, VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' })
  ).toBeNull();
});
