import { utsAccountImportDrain, webAccountCopyEnabled } from './account-import-config';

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

it('selects only the configured live drain scope and fails closed otherwise', () => {
  const enabled = { ...production, UTS_ACCOUNT_IMPORT_SCRUB: 'on' };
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
  expect(utsAccountImportDrain({ ...production, UTS_ACCOUNT_IMPORT_DRAIN: 'all' })).toBeNull();
});

it('keeps the dry-run and canary send fences of a still-set backfill flag', () => {
  const enabled = {
    ...production,
    UTS_ACCOUNT_IMPORT_SCRUB: 'on',
    UTS_ACCOUNT_IMPORT_DRAIN: 'all',
    UTS_ACCOUNT_IMPORT_CANARY_ID: 'fixture',
  };
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_BACKFILL: 'dry-run' })).toBeNull();
  expect(
    utsAccountImportDrain({
      ...enabled,
      UTS_ACCOUNT_IMPORT_BACKFILL: 'dry-run',
      UTS_ACCOUNT_IMPORT_DRAIN: 'canary',
    })
  ).toBeNull();
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_BACKFILL: 'canary' })).toBeNull();
  expect(
    utsAccountImportDrain({
      ...enabled,
      UTS_ACCOUNT_IMPORT_BACKFILL: 'canary',
      UTS_ACCOUNT_IMPORT_DRAIN: 'canary',
    })
  ).toEqual({ mode: 'canary', userId: 'fixture' });
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_BACKFILL: 'all' })).toEqual({
    mode: 'all',
  });
  expect(utsAccountImportDrain({ ...enabled, UTS_ACCOUNT_IMPORT_BACKFILL: 'ALL' })).toBeNull();
});
