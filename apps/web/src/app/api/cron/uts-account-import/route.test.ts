import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createUtsAccountImportCron } from '@/lib/uts-account-import-cron';
import {
  utsAccountImportConfig,
  type UtsImportConfig,
} from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { scanUtsAccountPages } from '@kilocode/web-shared/lib/uts-bff/account-import-scan';
import { drainUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { runUtsBulkImport } from '@kilocode/web-shared/lib/uts-bff/account-import-bulk';
import { readUtsBulkRun } from '@kilocode/web-shared/lib/uts-bff/account-import-bulk-state';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-scan', () => ({
  scanUtsAccountPages: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-drain', () => ({
  drainUtsAccounts: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-bulk', () => ({
  runUtsBulkImport: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-bulk-state', () => ({
  readUtsBulkRun: jest.fn(),
}));

const originalSecret = process.env.CRON_SECRET;
const syntheticSecret = 'synthetic-cron-secret';
const validAuthorization = `Bearer ${syntheticSecret}`;
const canary = { mode: 'canary', userId: 'fixture' } as const;
const config = jest.fn<UtsImportConfig, []>();
const authorityReady = jest.fn(async () => false);
const sendBulk = jest.fn();
const cron = createUtsAccountImportCron({ config, authorityReady, send: jest.fn(), sendBulk });
const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/uts-account-import?mode=all&userId=fixture', {
    headers: authorization === undefined ? {} : { authorization },
  });

beforeEach(() => {
  process.env.CRON_SECRET = syntheticSecret;
  jest.clearAllMocks();
  config.mockReturnValue({ scan: null, drain: canary });
});
afterEach(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
  globalThis.__kilocodeServerSecretRead = undefined;
});

it.each([undefined, 'Bearer wrong', syntheticSecret])(
  'rejects incorrect cron authorization',
  async authorization => {
    expect((await cron(request(authorization))).status).toBe(401);
    expect(scanUtsAccountPages).not.toHaveBeenCalled();
    expect(drainUtsAccounts).not.toHaveBeenCalled();
  }
);

it('denies authorization when the selected secret source fails, even if env matches', async () => {
  installServerSecretRead(
    Object.assign(
      async () => {
        throw new Error('unavailable');
      },
      { fromSts: () => true }
    )
  );
  expect((await cron(request(validAuthorization))).status).toBe(401);
});

it('short-circuits when off, including before secret access or telemetry', async () => {
  const read = jest.fn(async () => syntheticSecret);
  installServerSecretRead(read);
  const log = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const response = await GET(request());
    expect(response.status).toBe(204);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(read).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(scanUtsAccountPages).not.toHaveBeenCalled();
    expect(drainUtsAccounts).not.toHaveBeenCalled();
    expect(runUtsBulkImport).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it.each(['all', 'canary'])(
  'does not renew readiness for a disabled single %s drain',
  async drain => {
    const get = createUtsAccountImportCron({
      config: () =>
        utsAccountImportConfig({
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
          UTS_ACCOUNT_IMPORT_DRAIN: drain,
          UTS_ACCOUNT_IMPORT_CANARY_ID: 'fixture',
        }),
      authorityReady,
      send: jest.fn(),
      sendBulk,
    });
    expect((await get(request(validAuthorization))).status).toBe(204);
    expect(authorityReady).not.toHaveBeenCalled();
    expect(drainUtsAccounts).not.toHaveBeenCalled();
  }
);

it('does not claim any broad drain work while receiver readiness is absent', async () => {
  config.mockReturnValue({ scan: null, drain: { mode: 'all' } });
  const response = await cron(request(validAuthorization));
  expect(await response.json()).toMatchObject({
    drain_enabled: true,
    drain_authority_ready: false,
  });
  expect(authorityReady).toHaveBeenCalledTimes(1);
  expect(drainUtsAccounts).not.toHaveBeenCalled();
});

it('keeps a configured canary independent of broad readiness and ignores request selectors', async () => {
  jest.mocked(drainUtsAccounts).mockResolvedValue({
    claimed_count: 0,
    completed_count: 0,
    retry_count: 0,
    throttled_count: 0,
    sender_failure_count: 0,
    invariant_failure_count: 0,
    conflict_count: 0,
    readmitted_count: 0,
    oldest_pending_seconds: 0,
    refusals: {},
  });
  expect((await cron(request(validAuthorization))).status).toBe(200);
  expect(authorityReady).not.toHaveBeenCalled();
  expect(drainUtsAccounts).toHaveBeenCalledWith(
    canary,
    expect.any(Function),
    expect.any(AbortSignal)
  );
});

it('makes no readiness request when broad batch activation is off', async () => {
  const bulk = { mode: 'all', scan: 'fixture' } as const;
  config.mockReturnValue({ scan: null, drain: null, bulk });
  jest.mocked(readUtsBulkRun).mockResolvedValueOnce(null);
  const response = await cron(request(validAuthorization));
  expect(await response.json()).toMatchObject({ batch_active: false });
  expect(authorityReady).not.toHaveBeenCalled();
  expect(runUtsBulkImport).not.toHaveBeenCalled();
});

it('keeps a wide batch tick behind readiness without falling back to legacy dispatch', async () => {
  const bulk = { mode: 'all', scan: 'fixture' } as const;
  config.mockReturnValue({ scan: null, drain: null, bulk });
  jest.mocked(readUtsBulkRun).mockResolvedValueOnce({ ...bulk, generation: 'fixture', rate: 100 });
  expect((await cron(request(validAuthorization))).status).toBe(200);
  expect(runUtsBulkImport).not.toHaveBeenCalled();
  expect(scanUtsAccountPages).not.toHaveBeenCalled();
  expect(drainUtsAccounts).not.toHaveBeenCalled();

  jest.mocked(readUtsBulkRun).mockResolvedValueOnce({ ...bulk, generation: 'fixture', rate: 100 });
  authorityReady.mockResolvedValueOnce(true);
  jest.mocked(runUtsBulkImport).mockResolvedValueOnce({ active: false });
  const result = await cron(request(validAuthorization));
  expect(await result.json()).toMatchObject({ batch_active: false, drain_authority_ready: true });
  expect(runUtsBulkImport).toHaveBeenCalledWith(bulk, sendBulk, expect.any(AbortSignal));
});
