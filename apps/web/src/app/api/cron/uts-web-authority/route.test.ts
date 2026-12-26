import { captureException } from '@sentry/nextjs';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainWebAuthorityHold } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import { renewWebAuthorityReadiness } from '@kilocode/web-shared/lib/uts-bff/web-authority-readiness';
import { GET } from './route';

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

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    CRON_SECRET: 'fixture-cron-secret',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_WEB_AUTHORITY_HEARTBEAT: undefined,
  });
  jest.mocked(drainWebAuthority).mockResolvedValue(counts);
  jest.mocked(drainWebAuthorityHold).mockResolvedValue('idle');
  jest.mocked(renewWebAuthorityReadiness).mockResolvedValue(false);
});

afterEach(() => jest.restoreAllMocks());

function request(authorization = 'Bearer fixture-cron-secret') {
  return new Request('http://localhost/api/cron/uts-web-authority', {
    headers: { authorization },
  });
}

it('drains Web authority in production', async () => {
  const response = await GET(request());
  expect(response.status).toBe(200);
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
  jest.mocked(drainWebAuthority).mockRejectedValueOnce(error);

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
  process.env.UTS_WEB_AUTHORITY_HEARTBEAT = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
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
  process.env.UTS_WEB_AUTHORITY_HEARTBEAT = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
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
  process.env.UTS_WEB_AUTHORITY_HEARTBEAT = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  jest.mocked(drainWebAuthority).mockResolvedValue({
    ...counts,
    dead: 1,
  });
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
