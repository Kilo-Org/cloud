import { captureException } from '@sentry/nextjs';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@/lib/cron-run-lock', () => ({ withCronRunLock: jest.fn() }));
jest.mock('@/lib/auto-routing-usage-hourly-rollup', () => ({
  buildAutoRoutingUsageHours: jest.fn(),
}));

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readServerSecret).mockResolvedValue('fixture-secret');
});

function request(authorization?: string) {
  return new Request('http://localhost/api/cron/auto-routing-usage-rollup', {
    headers: authorization ? { authorization } : {},
  });
}

test('requires cron authorization before acquiring the routing job lock or writing', async () => {
  expect((await GET(request())).status).toBe(401);
  expect((await GET(request('Bearer wrong'))).status).toBe(401);
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildAutoRoutingUsageHours).not.toHaveBeenCalled();
});

test('a secret-store read failure returns 500 without the secret or credentials', async () => {
  jest
    .mocked(readServerSecret)
    .mockRejectedValue(new Error('store unreachable: fixture-secret leaked-detail'));

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Cron secret unavailable' });
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildAutoRoutingUsageHours).not.toHaveBeenCalled();
  expect(captureException).toHaveBeenCalledTimes(1);
  const reported = String(jest.mocked(captureException).mock.calls[0]);
  expect(reported).toContain('CRON_SECRET');
  expect(reported).not.toContain('fixture-secret');
  expect(reported).not.toContain('leaked-detail');
});

test('an authorized run uses the separate routing lock and reports failed builds', async () => {
  jest.mocked(withCronRunLock).mockImplementation(async (_, __, run) => ({
    locked: false,
    value: await run(),
  }));
  const summary = {
    built: ['2026-11-10T08:00:00Z'],
    failed: ['2026-11-10T09:00:00Z'],
    overBudget: [],
    remaining: [],
    resumeEnd: null,
    withoutTaskCoverage: ['2026-11-10T08:00:00Z'],
  };
  jest.mocked(buildAutoRoutingUsageHours).mockResolvedValue(summary);

  const response = await GET(request('Bearer fixture-secret'));
  expect(withCronRunLock).toHaveBeenCalledWith(
    'routing-usage-rollup',
    expect.any(Number),
    expect.any(Function)
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    built: 1,
    failed: summary.failed,
    overBudget: [],
    remaining: 0,
    hoursWithoutTaskCoverage: 1,
    success: false,
  });
});
