import { utsAccountImportDrain, webAccountCopyEnabled } from './account-import-config';

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

it('keeps copying during a Web browser rollback, but not in previews', () => {
  expect(webAccountCopyEnabled(production)).toBe(true);
  expect(webAccountCopyEnabled({ ...production, UTS_BROWSER_SESSIONS: 'off' })).toBe(true);
  expect(
    webAccountCopyEnabled({
      ...production,
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      UTS_BROWSER_SESSIONS: 'on',
    })
  ).toBe(false);
});

it.each(['development', 'test'])('requires UTS browser opt-in in %s', nodeEnv => {
  const local = { NODE_ENV: nodeEnv };
  expect(webAccountCopyEnabled(local)).toBe(false);
  expect(webAccountCopyEnabled({ ...local, UTS_BROWSER_SESSIONS: 'off' })).toBe(false);
  expect(webAccountCopyEnabled({ ...local, UTS_BROWSER_SESSIONS: 'on' })).toBe(true);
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
  expect(utsAccountImportDrain({ ...production, UTS_ACCOUNT_IMPORT_DRAIN: 'all' })).toEqual({
    mode: 'all',
  });
});
