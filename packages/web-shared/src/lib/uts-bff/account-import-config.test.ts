import { utsAccountImportConfig } from './account-import-config';

const production = {
  NODE_ENV: 'production',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
  UTS_ACCOUNT_IMPORT_SCRUB: 'on',
  UTS_WEB_AUTHORITY_SCRUB: 'on',
  UTS_WEB_AUTHORITY_OUTBOX: 'on',
  UTS_WEB_AUTHORITY_HOLD: 'on',
  UTS_WEB_ORGANIZATION_AUTHORITY_HOLD: 'on',
  UTS_WEB_AUTHORITY_HEARTBEAT: 'on',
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
  { UTS_WEB_AUTHORITY_OUTBOX: undefined },
  { UTS_WEB_AUTHORITY_HOLD: undefined },
  { UTS_WEB_ORGANIZATION_AUTHORITY_HOLD: undefined },
  { UTS_WEB_AUTHORITY_HEARTBEAT: undefined },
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

it('requires the independent batch selector and does not fall back on partial all configuration', () => {
  const env = {
    ...production,
    UTS_ACCOUNT_IMPORT_BATCH_WEB: 'on',
    UTS_ACCOUNT_IMPORT_BACKFILL: 'all',
    UTS_ACCOUNT_IMPORT_DRAIN: 'all',
    UTS_ACCOUNT_IMPORT_SCAN: 'fixture',
  };
  expect(utsAccountImportConfig(env)).toEqual({ ...off, bulk: { mode: 'all', scan: 'fixture' } });
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_DRAIN: 'off' })).toEqual(off);
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_SCRUB: undefined })).toEqual(off);
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BACKFILL: 'dry-run' })).toEqual({
    ...off,
    bulk: { mode: 'dry-run', scan: 'fixture' },
  });
  expect(utsAccountImportConfig({ ...env, UTS_ACCOUNT_IMPORT_BATCH_WEB: 'off' })).toEqual({
    scan: { mode: 'all', scan: 'fixture' },
    drain: { mode: 'all' },
  });
});
