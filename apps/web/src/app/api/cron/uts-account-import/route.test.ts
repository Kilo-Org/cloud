import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { scanUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-scan';
import { drainUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-scan', () => ({
  scanUtsAccounts: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-drain', () => ({
  drainUtsAccounts: jest.fn(),
}));

const originalSecret = process.env.CRON_SECRET;
const syntheticSecret = 'synthetic-cron-secret';
const validAuthorization = `Bearer ${syntheticSecret}`;
const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/uts-account-import?mode=all&userId=fixture', {
    headers: authorization === undefined ? {} : { authorization },
  });

beforeEach(() => {
  process.env.CRON_SECRET = syntheticSecret;
});
afterEach(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
  globalThis.__kilocodeServerSecretRead = undefined;
});

it.each([undefined, 'Bearer wrong', syntheticSecret])(
  'rejects incorrect cron authorization',
  async authorization => {
    expect((await GET(request(authorization))).status).toBe(401);
    expect(scanUtsAccounts).not.toHaveBeenCalled();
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
  expect((await GET(request(validAuthorization))).status).toBe(401);
});

it('does no work when unconfigured and does not accept a selector or mode from the URL', async () => {
  const response = await GET(request(validAuthorization));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ backfill_mode: 'off', drain_enabled: false });
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(scanUtsAccounts).not.toHaveBeenCalled();
  expect(drainUtsAccounts).not.toHaveBeenCalled();
});
