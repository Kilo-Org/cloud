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

it('selects only the configured live drain scope and fails closed otherwise', () => {
  const enabled = production;
  expect(utsAccountImportDrain(enabled)).toBeNull();
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_DRAIN: 'all' })).toEqual({
    mode: 'all',
  });
  expect(
    utsAccountImportDrain({
      ...enabled,
      UTS_ACCOUNT_IMPORT_DRAIN: 'canary',
      UTS_ACCOUNT_IMPORT_CANARY_ID: 'fixture',
    })
  ).toEqual({ mode: 'canary', userId: 'fixture' });
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_DRAIN: 'canary' })).toBeNull();
  expect(
    utsAccountImportDrain({
      ...enabled,
      UTS_ACCOUNT_IMPORT_DRAIN: 'canary',
      UTS_ACCOUNT_IMPORT_CANARY_ID: 'uts_fixture',
    })
  ).toBeNull();
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_DRAIN: 'true' })).toBeNull();
  expect(
    utsAccountImportDrain({ ...enabled, VERCEL_ENV: 'preview', UTS_ACCOUNT_IMPORT_DRAIN: 'all' })
  ).toBeNull();
  expect(utsAccountImportDrain({ ...production, UTS_ACCOUNT_IMPORT_DRAIN: 'all' })).toEqual({
    mode: 'all',
  });
});
