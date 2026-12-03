import { POST } from './route';
import { dispatchWatchPrMaintenance } from '@/lib/cloud-agent/watch-pr-maintenance';
import { enablePullRequestAutoFixWorkspaces } from '@/lib/cloud-agent/pr-auto-fix';
import { after } from 'next/server';
import { warnExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { readInternalApiSecret } from '@kilocode/web-shared/lib/internal-api-secret';
import type * as StsContracts from '@kilocode/sts-contracts';

jest.mock('next/server', () => ({ ...jest.requireActual('next/server'), after: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({ warnExceptInTest: jest.fn() }));

jest.mock('@/lib/cloud-agent/pr-auto-fix', () => ({
  enablePullRequestAutoFixWorkspaces: jest.fn(async () => ({ enabled: 0, unavailable: 0 })),
}));

jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(async () => 'synthetic-internal-secret'),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  STS_URL:
    jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts').STS_ISSUERS.production,
}));
jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/constants'),
  APP_URL: 'https://app.kilo.ai',
}));
jest.mock('@/lib/cloud-agent/watch-pr-maintenance', () => ({
  dispatchWatchPrMaintenance: jest.fn(async () => undefined),
}));

function request(body: unknown, authorized = true) {
  return new Request('http://localhost/api/internal/cloud-agent/pr-maintenance/dispatch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorized ? { 'x-internal-api-key': 'synthetic-internal-secret' } : {}),
    },
    body: JSON.stringify(body),
  });
}
beforeEach(() => jest.clearAllMocks());
afterEach(() => jest.restoreAllMocks());

it('rejects the legacy key in production without reading the secret', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
  expect((await POST(request({}))).status).toBe(401);
  expect(readInternalApiSecret).not.toHaveBeenCalled();
  expect(dispatchWatchPrMaintenance).not.toHaveBeenCalled();
});

it('authenticates before parsing or dispatching work', async () => {
  const response = await POST(request({}, false));
  expect(response.status).toBe(401);
  expect(dispatchWatchPrMaintenance).not.toHaveBeenCalled();
  expect(enablePullRequestAutoFixWorkspaces).not.toHaveBeenCalled();
});

it.each([
  { limit: 0 },
  { limit: 21 },
  { watchId: 'not-a-uuid' },
  { watchId: 'oauth/example' },
  { unexpected: true },
])('rejects invalid bounded dispatch input %j', async body => {
  expect((await POST(request(body))).status).toBe(400);
  expect(dispatchWatchPrMaintenance).not.toHaveBeenCalled();
});

it('accepts a bounded scheduler request and returns the compatibility receipt', async () => {
  const watchId = '10000000-0000-4000-8000-000000000001';
  const response = await POST(request({ watchId, limit: 20 }));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ scheduled: [] });
  expect(dispatchWatchPrMaintenance).toHaveBeenCalledWith({ watchId, limit: 20 });
  expect(after).not.toHaveBeenCalled();
});

it('returns the cron receipt before best-effort enrollment, even if enrollment fails', async () => {
  jest.mocked(enablePullRequestAutoFixWorkspaces).mockRejectedValueOnce(new Error('query failed'));
  const response = await POST(request({}));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ scheduled: [] });
  expect(dispatchWatchPrMaintenance).toHaveBeenCalledWith({ limit: 20 });
  expect(enablePullRequestAutoFixWorkspaces).not.toHaveBeenCalled();
  const callback = jest.mocked(after).mock.calls[0]?.[0];
  if (typeof callback !== 'function') throw new Error('Missing enrollment callback');
  await callback();
  expect(enablePullRequestAutoFixWorkspaces).toHaveBeenCalledTimes(1);
  expect(warnExceptInTest).toHaveBeenCalledWith('pr_maintenance_enrollment_failed');
});

it('preserves the dispatch receipt if enrollment cannot be scheduled', async () => {
  jest.mocked(after).mockImplementationOnce(() => {
    throw new Error('registration failed');
  });
  expect((await POST(request({}))).status).toBe(200);
  expect(enablePullRequestAutoFixWorkspaces).not.toHaveBeenCalled();
  expect(warnExceptInTest).toHaveBeenCalledWith('pr_maintenance_enrollment_schedule_failed');
});
