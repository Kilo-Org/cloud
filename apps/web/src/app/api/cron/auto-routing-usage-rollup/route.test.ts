import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildScheduledAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';
import { GET } from './route';

jest.mock('@kilocode/web-shared/lib/server-secret', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/server-secret'),
  readServerSecret: jest.fn(),
}));
jest.mock('@/lib/cron-run-lock', () => ({ withCronRunLock: jest.fn() }));
jest.mock('@/lib/auto-routing-usage-hourly-rollup', () => ({
  buildScheduledAutoRoutingUsageHours: jest.fn(),
}));

const SWITCH = 'AUTO_ROUTING_USAGE_SCHEDULED_BUILDS_ENABLED';

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readServerSecret).mockResolvedValue('fixture-secret');
  process.env[SWITCH] = 'true';
});

afterEach(() => {
  delete process.env[SWITCH];
});

function request(authorization?: string) {
  return new Request('http://localhost/api/cron/auto-routing-usage-rollup', {
    headers: authorization ? { authorization } : {},
  });
}

test('rejects an unauthorized request with 401 even while the switch is unset', async () => {
  delete process.env[SWITCH];
  const response = await GET(request());
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: 'Unauthorized' });
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
});

test('requires cron authorization before acquiring the routing job lock or writing', async () => {
  expect((await GET(request())).status).toBe(401);
  expect((await GET(request('Bearer wrong'))).status).toBe(401);
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
});

test('an unreadable secret answers a retryable 503 without the secret or running', async () => {
  const unavailable = new Error('store unreachable: fixture-secret leaked-detail');
  unavailable.name = 'SecretUnavailableError';
  jest.mocked(readServerSecret).mockRejectedValue(unavailable);

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('30');
  const body = await response.text();
  expect(body).not.toContain('fixture-secret');
  expect(body).not.toContain('leaked-detail');
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
});

test('any other secret read failure refuses as unauthorized', async () => {
  jest.mocked(readServerSecret).mockRejectedValue(new Error('unexpected'));

  expect((await GET(request('Bearer fixture-secret'))).status).toBe(401);
  expect(withCronRunLock).not.toHaveBeenCalled();
});

test('an authorized run uses the separate routing lock and reports failed builds', async () => {
  jest.mocked(withCronRunLock).mockImplementation(async (_, __, run) => ({
    locked: false,
    value: await run(),
  }));
  const summary = {
    window: { start: '2026-12-03T00:00:00.000Z', end: '2026-12-14T11:00:00.000Z' },
    pending: 12,
    missing: ['2026-12-14T09:00:00.000Z'],
    stale: [],
    selected: ['2026-12-14T10:00:00.000Z', '2026-12-14T09:00:00.000Z'],
    built: ['2026-12-14T10:00:00.000Z'],
    failed: ['2026-12-14T09:00:00.000Z'],
    overBudget: [],
    deferred: ['2026-12-14T08:00:00.000Z', '2026-12-14T07:00:00.000Z', '2026-12-14T06:00:00.000Z'],
    remaining: 5,
    mismatches: [
      {
        hour: '2026-12-14T10:00:00.000Z',
        requestCountDifference: 1,
        costMicrodollarsDifference: 16,
      },
      {
        hour: '2026-12-14T05:00:00.000Z',
        requestCountDifference: null,
        costMicrodollarsDifference: null,
      },
    ],
    withoutTaskCoverage: [
      '2026-12-14T10:00:00.000Z',
      '2026-12-14T05:00:00.000Z',
      '2026-12-14T04:00:00.000Z',
      '2026-12-14T03:00:00.000Z',
    ],
    retryStateAvailable: true,
    durationMs: 12,
  };
  jest.mocked(buildScheduledAutoRoutingUsageHours).mockResolvedValue(summary);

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
    deferred: 3,
    remaining: 5,
    mismatches: 2,
    hoursWithoutTaskCoverage: 4,
    success: false,
  });
});

test.each([undefined, '', 'false', 'TRUE', '1', 'on'])(
  'with the switch set to %p an authorized run builds no hours',
  async value => {
    if (value === undefined) delete process.env[SWITCH];
    else process.env[SWITCH] = value;

    const response = await GET(request('Bearer fixture-secret'));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ skipped: 'disabled' });
    expect(withCronRunLock).not.toHaveBeenCalled();
    expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
  }
);

test('an overlapping run skips while the previous run holds the routing lock', async () => {
  jest.mocked(withCronRunLock).mockResolvedValue({ locked: true });

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ skipped: 'locked' });
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
});
