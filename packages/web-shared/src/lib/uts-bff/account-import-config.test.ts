import { utsAccountImportConfig, webAccountCopyEnabled } from './account-import-config';

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
  UTS_ACCOUNT_IMPORT_SCRUB: 'on',
};
const off = { scan: null, drain: null };

it.each([
  { NODE_ENV: 'development' },
  { VERCEL: undefined },
  { VERCEL_ENV: 'preview' },
  { VERCEL_TARGET_ENV: 'staging' },
  { UTS_ACCOUNT_IMPORT_BACKFILL: 'ALL' },
  { UTS_ACCOUNT_IMPORT_DRAIN: 'true' },
  { UTS_ACCOUNT_IMPORT_SCAN: 'not a run name' },
])('fails closed for mismatched or malformed configuration: %p', patch => {
  expect(
    utsAccountImportConfig({
      ...production,
      UTS_ACCOUNT_IMPORT_BACKFILL: 'all',
      UTS_ACCOUNT_IMPORT_DRAIN: 'all',
      ...patch,
    })
  ).toEqual(off);
});

it('defaults off and never selects a canary without one exact subject', () => {
  expect(utsAccountImportConfig(production)).toEqual(off);
  expect(utsAccountImportConfig({ ...production, UTS_ACCOUNT_IMPORT_DRAIN: 'canary' })).toEqual(
    off
  );
  expect(
    utsAccountImportConfig({
      ...production,
      UTS_ACCOUNT_IMPORT_BACKFILL: 'canary',
      UTS_ACCOUNT_IMPORT_CANARY_ID: 'uts_fixture',
    })
  ).toEqual(off);
});

it('keeps dry-run send-free and never widens a canary with an all sender', () => {
  const env = {
    ...production,
    UTS_ACCOUNT_IMPORT_DRAIN: 'all',
    UTS_ACCOUNT_IMPORT_CANARY_ID: 'fixture',
  };
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BACKFILL: 'dry-run' })).toEqual({
    scan: { mode: 'dry-run', scan: 'initial' },
    drain: null,
  });
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BACKFILL: 'canary' })).toEqual({
    scan: { mode: 'canary', scan: 'initial', userId: 'fixture' },
    drain: null,
  });
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_DRAIN: 'canary' })).toEqual({
    scan: null,
    drain: { mode: 'canary', userId: 'fixture' },
  });
});

it('requires active deletion scrubbing for live scan or dispatch but not dry-run', () => {
  const env = {
    ...production,
    UTS_ACCOUNT_IMPORT_SCRUB: undefined,
    UTS_ACCOUNT_IMPORT_DRAIN: 'all',
  };
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BACKFILL: 'all' })).toEqual(off);
  expect(utsAccountImportConfig(env)).toEqual(off);
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BACKFILL: 'dry-run' })).toEqual({
    scan: { mode: 'dry-run', scan: 'initial' },
    drain: null,
  });
});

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
