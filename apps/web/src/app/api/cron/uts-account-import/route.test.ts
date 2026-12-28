import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { createUtsAccountImportCron, WORK_BUDGET_MS } from '@/lib/uts-account-import-cron';
import type { UtsImportScope } from '@kilocode/web-shared/lib/uts-bff/account-import-config';
import { drainUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { GET, maxDuration } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/account-import-drain', () => ({
  drainUtsAccounts: jest.fn(),
}));

it('runs the drain under a four-minute deadline inside the five-minute max duration', async () => {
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
  const timeout = jest.spyOn(AbortSignal, 'timeout');
  try {
    expect((await cron(request(validAuthorization))).status).toBe(200);
    // The handler builds its own deadline; the platform limit only bounds the whole route.
    expect(WORK_BUDGET_MS).toBe(240_000);
    expect(timeout).toHaveBeenCalledWith(WORK_BUDGET_MS);
    expect(maxDuration).toBeGreaterThan(WORK_BUDGET_MS / 1000);
    const deadline = jest.mocked(drainUtsAccounts).mock.calls[0][2];
    expect(deadline).toBeInstanceOf(AbortSignal);
    expect(deadline.aborted).toBe(false);
  } finally {
    timeout.mockRestore();
  }
});

const originalEnv = process.env;
const syntheticSecret = 'synthetic-cron-secret';
const validAuthorization = `Bearer ${syntheticSecret}`;
const canary = { mode: 'canary', userId: 'fixture' } as const;
const config = jest.fn<UtsImportScope | null, []>();
const authorityReady = jest.fn(async () => false);
const cron = createUtsAccountImportCron({ config, authorityReady, send: jest.fn() });
const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/uts-account-import?mode=all&userId=fixture', {
    headers: authorization === undefined ? {} : { authorization },
  });

beforeEach(() => {
  process.env = {
    ...originalEnv,
    CRON_SECRET: syntheticSecret,
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
  };
  jest.clearAllMocks();
  config.mockReturnValue(canary);
});
afterEach(() => {
  process.env = originalEnv;
  globalThis.__kilocodeServerSecretRead = undefined;
});

it.each([undefined, 'Bearer wrong', syntheticSecret])(
  'rejects incorrect cron authorization',
  async authorization => {
    expect((await cron(request(authorization))).status).toBe(401);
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

it('answers a retryable 503, never 401, when the cron secret cannot be read', async () => {
  // A selected secret the bundle does not carry: the read fails with SecretUnavailableError.
  installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));
  const response = await cron(request(validAuthorization));
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('30');
  expect(drainUtsAccounts).not.toHaveBeenCalled();
});

it('short-circuits outside a serving deployment, including before secret access or telemetry', async () => {
  process.env = {
    ...process.env,
    NODE_ENV: 'development',
    UTS_ACCOUNT_IMPORT_DRAIN: 'all',
  };
  const read = jest.fn(async () => syntheticSecret);
  installServerSecretRead(read);
  const log = jest.spyOn(console, 'info').mockImplementation(() => {});
  try {
    const response = await GET(request());
    expect(response.status).toBe(204);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(read).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(drainUtsAccounts).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

it('does not claim any broad drain work while receiver readiness is absent', async () => {
  config.mockReturnValue({ mode: 'all' });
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
