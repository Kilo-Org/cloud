import { captureException } from '@sentry/nextjs';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { GET, maxDuration } from './route';

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-drain', () => ({
  drainWebAuthority: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => ({
  drainWebAuthorityHold: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-readiness', () => ({
  renewWebAuthorityReadiness: jest.fn(),
}));
jest.mock('@/lib/user', () => ({ softDeleteUser: jest.fn() }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

const counts = { enabled: true, claimed: 1, done: 1, dead: 0, retry: 0, expired: 0 } as const;
const emptyCounts = {
  enabled: true,
  claimed: 0,
  done: 0,
  dead: 0,
  retry: 0,
  expired: 0,
} as const;

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(drainWebAuthority).mockReset();
  jest.mocked(drainWebAuthorityHold).mockReset();
  jest.mocked(renewWebAuthorityReadiness).mockReset();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CRON_SECRET: 'fixture-cron-secret',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  jest.mocked(drainWebAuthority).mockResolvedValueOnce(counts).mockResolvedValue(emptyCounts);
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('idle');
  jest.mocked(renewWebAuthorityReadiness).mockResolvedValue(false);
});

afterEach(() => jest.restoreAllMocks());

function request(authorization = 'Bearer fixture-cron-secret') {
  return new Request('http://localhost/api/cron/uts-web-authority', {
    headers: { authorization },
  });
}

it('exports a maxDuration that covers an in-flight hold chunk', () => {
  expect(maxDuration).toBe(120);
});

it('drains Web authority in production', async () => {
  const response = await GET(request());
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({ ...counts, holds: 'idle', ready: false });
});
it.each([
  ['preview', 'preview'],
  ['preview', 'staging'],
  ['development', 'development'],
])('skips %s/%s', async (environment, target) => {
  process.env.VERCEL_ENV = environment;
  process.env.VERCEL_TARGET_ENV = target;
  const response = await GET(request());
  await expect(response.json()).resolves.toEqual({ enabled: false });
  expect(drainWebAuthority).not.toHaveBeenCalled();
});

it('rejects unauthorized production requests without draining', async () => {
  expect((await GET(request('Bearer wrong'))).status).toBe(401);
  expect(drainWebAuthority).not.toHaveBeenCalled();
});

it('logs failure metadata and reports dispatch errors', async () => {
  const error = new TypeError('synthetic authority failure');
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.mocked(drainWebAuthority).mockReset().mockRejectedValueOnce(error);

  const response = await GET(request());

  expect(response.status).toBe(500);
  await expect(response.json()).resolves.toEqual({ error: 'Authority dispatch failed' });
  expect(consoleError).toHaveBeenCalledWith('[cron/uts-web-authority] failed', {
    errorName: 'TypeError',
  });
  expect(captureException).toHaveBeenCalledWith(error, {
    tags: { endpoint: 'cron/uts-web-authority' },
  });
});

it('renews readiness while only a committed recovery-required hold remains', async () => {
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('recovery_required');
  jest.mocked(renewWebAuthorityReadiness).mockResolvedValue(true);
  const response = await GET(request());
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    ...counts,
    holds: 'recovery_required',
    ready: true,
  });
  expect(renewWebAuthorityReadiness).toHaveBeenCalledTimes(1);
});

it('delegates settlement to the canonical readiness query while external reconciliation remains', async () => {
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('external_reconciliation_required');
  const response = await GET(request());
  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({
    ...counts,
    holds: 'external_reconciliation_required',
    ready: false,
  });
  expect(renewWebAuthorityReadiness).toHaveBeenCalledTimes(1);
});

it('renews readiness when a batch settles a subject-scoped dead outbox row', async () => {
  jest
    .mocked(drainWebAuthority)
    .mockReset()
    .mockResolvedValueOnce({ ...counts, dead: 1 })
    .mockResolvedValue(emptyCounts);
  jest.mocked(renewWebAuthorityReadiness).mockResolvedValue(true);
  const response = await GET(request());
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({
    ...counts,
    dead: 1,
    holds: 'idle',
    ready: true,
  });
  expect(renewWebAuthorityReadiness).toHaveBeenCalledTimes(1);
});

it('aggregates multiple outbox batches including sequential per-subject dead rows', async () => {
  jest
    .mocked(drainWebAuthority)
    .mockReset()
    .mockResolvedValueOnce({
      enabled: true,
      claimed: 16,
      done: 12,
      dead: 2,
      retry: 1,
      expired: 1,
    })
    .mockResolvedValueOnce({
      enabled: true,
      claimed: 5,
      done: 3,
      dead: 1,
      retry: 1,
      expired: 0,
    })
    .mockResolvedValue(emptyCounts);

  const response = await GET(request());

  await expect(response.json()).resolves.toEqual({
    enabled: true,
    claimed: 21,
    done: 15,
    dead: 3,
    retry: 2,
    expired: 1,
    holds: 'idle',
    ready: false,
  });
  expect(drainWebAuthority).toHaveBeenCalledTimes(3);
});

it('stops outbox draining immediately on a retry-only batch', async () => {
  jest
    .mocked(drainWebAuthority)
    .mockReset()
    .mockResolvedValueOnce({
      enabled: true,
      claimed: 4,
      done: 0,
      dead: 0,
      retry: 4,
      expired: 0,
    })
    .mockResolvedValue(emptyCounts);

  const response = await GET(request());

  await expect(response.json()).resolves.toEqual({
    enabled: true,
    claimed: 4,
    done: 0,
    dead: 0,
    retry: 4,
    expired: 0,
    holds: 'idle',
    ready: false,
  });
  expect(drainWebAuthority).toHaveBeenCalledTimes(1);
});

it('stops outbox draining and fails closed when a later batch is disabled', async () => {
  jest
    .mocked(drainWebAuthority)
    .mockReset()
    .mockResolvedValueOnce(counts)
    .mockResolvedValueOnce({ enabled: false })
    .mockResolvedValue(emptyCounts);

  const response = await GET(request());

  expect(response.status).toBe(503);
  await expect(response.json()).resolves.toEqual({
    enabled: false,
    holds: 'idle',
    ready: false,
  });
  expect(drainWebAuthority).toHaveBeenCalledTimes(2);
});

it('drains progressing hold outcomes until idle', async () => {
  jest
    .mocked(drainWebAuthorityHold)
    .mockResolvedValueOnce('committed')
    .mockResolvedValueOnce('aborted')
    .mockResolvedValueOnce('pending')
    .mockResolvedValue('idle');

  const response = await GET(request());

  await expect(response.json()).resolves.toEqual({
    ...counts,
    holds: 'pending',
    ready: false,
  });
  expect(drainWebAuthorityHold).toHaveBeenCalledTimes(4);
});

it.each([
  ['recovery_required'],
  ['external_reconciliation_required'],
  ['failed'],
  ['lost_lease'],
] as const)('stops hold draining immediately on %s', async outcome => {
  jest.mocked(drainWebAuthorityHold).mockResolvedValueOnce(outcome).mockResolvedValue('committed');

  const response = await GET(request());

  await expect(response.json()).resolves.toEqual({
    ...counts,
    holds: outcome,
    ready: false,
  });
  expect(drainWebAuthorityHold).toHaveBeenCalledTimes(1);
});

it('caps hold draining at MAX_HOLD_ITERATIONS when pending repeats', async () => {
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('pending');

  const response = await GET(request());

  await expect(response.json()).resolves.toEqual({
    ...counts,
    holds: 'pending',
    ready: false,
  });
  expect(drainWebAuthorityHold).toHaveBeenCalledTimes(32);
});

it('stops both drain loops once the deadline is reached', async () => {
  const start = 1_000_000;
  const now = jest
    .spyOn(Date, 'now')
    .mockReturnValueOnce(start)
    .mockReturnValue(start + 45_000);
  try {
    jest.mocked(drainWebAuthority).mockReset().mockResolvedValue(counts);
    jest.mocked(drainWebAuthorityHold).mockResolvedValue('committed');

    const response = await GET(request());

    await expect(response.json()).resolves.toEqual({
      ...counts,
      holds: 'committed',
      ready: false,
    });
    expect(drainWebAuthority).toHaveBeenCalledTimes(1);
    expect(drainWebAuthorityHold).toHaveBeenCalledTimes(1);
  } finally {
    now.mockRestore();
  }
});

it('skips drain calls when the request signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const abortedRequest = new Request('https://example.test/api/cron/uts-web-authority', {
    headers: { authorization: 'Bearer fixture-cron-secret' },
    signal: controller.signal,
  });

  const response = await GET(abortedRequest);

  await expect(response.json()).resolves.toEqual({
    ...emptyCounts,
    holds: 'idle',
    ready: false,
  });
  expect(drainWebAuthority).not.toHaveBeenCalled();
  expect(drainWebAuthorityHold).not.toHaveBeenCalled();
});
