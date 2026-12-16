import { captureException } from '@sentry/nextjs';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { withCronRunLock } from '@/lib/cron-run-lock';
import { buildScheduledAutoRoutingUsageHours } from '@/lib/auto-routing-usage-hourly-rollup';
import { buildScheduledManualRequestLabelUsageHours } from '@/lib/manual-request-label-usage-hourly-rollup';
import { GET } from './route';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/server-secret', () => ({ readServerSecret: jest.fn() }));
jest.mock('@/lib/cron-run-lock', () => ({ withCronRunLock: jest.fn() }));
jest.mock('@/lib/auto-routing-usage-hourly-rollup', () => ({
  buildScheduledAutoRoutingUsageHours: jest.fn(),
}));
jest.mock('@/lib/manual-request-label-usage-hourly-rollup', () => ({
  buildScheduledManualRequestLabelUsageHours: jest.fn(),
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

test('a secret-store read failure returns 500 without the secret or credentials', async () => {
  jest
    .mocked(readServerSecret)
    .mockRejectedValue(new Error('store unreachable: fixture-secret leaked-detail'));

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Cron secret unavailable' });
  expect(withCronRunLock).not.toHaveBeenCalled();
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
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
  jest
    .mocked(buildScheduledManualRequestLabelUsageHours)
    .mockResolvedValue({ pending: 3, built: ['2026-12-14T10:00:00.000Z'], failed: [] });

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
    manualLabels: { pending: 3, built: 1, failed: [] },
    success: false,
  });
  const routingDeadline = jest.mocked(buildScheduledAutoRoutingUsageHours).mock.calls[0][0];
  const manualDeadline = jest.mocked(buildScheduledManualRequestLabelUsageHours).mock.calls[0][0];
  expect(manualDeadline).toEqual(routingDeadline);
});

const SUCCESSFUL_ROUTING_RUN = {
  window: { start: '2026-12-03T00:00:00.000Z', end: '2026-12-14T11:00:00.000Z' },
  pending: 0,
  missing: [],
  stale: [],
  selected: [],
  built: [],
  failed: [],
  overBudget: [],
  deferred: [],
  remaining: 0,
  mismatches: [],
  withoutTaskCoverage: [],
  retryStateAvailable: true,
  durationMs: 1,
};

function runUnderLock() {
  jest.mocked(withCronRunLock).mockImplementation(async (_, __, run) => ({
    locked: false,
    value: await run(),
  }));
}

test('a failed labelled manual hour fails an otherwise successful run', async () => {
  runUnderLock();
  jest.mocked(buildScheduledAutoRoutingUsageHours).mockResolvedValue(SUCCESSFUL_ROUTING_RUN);
  jest
    .mocked(buildScheduledManualRequestLabelUsageHours)
    .mockResolvedValue({ pending: 1, built: [], failed: ['2026-12-14T10:00:00.000Z'] });

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(500);
  expect(await response.json()).toMatchObject({
    success: false,
    manualLabels: { pending: 1, built: 0, failed: ['2026-12-14T10:00:00.000Z'] },
  });
});

test('labelled manual hours get the run deadline after the routing build used 30 s', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-14T11:30:00.000Z') });
  try {
    runUnderLock();
    jest.mocked(buildScheduledAutoRoutingUsageHours).mockImplementation(async () => {
      jest.advanceTimersByTime(30_000);
      return SUCCESSFUL_ROUTING_RUN;
    });
    jest
      .mocked(buildScheduledManualRequestLabelUsageHours)
      .mockResolvedValue({ pending: 0, built: [], failed: [] });

    expect((await GET(request('Bearer fixture-secret'))).status).toBe(200);

    const [routing] = jest.mocked(buildScheduledAutoRoutingUsageHours).mock.calls[0];
    const [manual] = jest.mocked(buildScheduledManualRequestLabelUsageHours).mock.calls[0];
    expect(routing.deadline - Date.now()).toBe(200_000 - 30_000);
    expect(manual.deadline).toBe(routing.deadline);
    expect(manual.now).toBe(routing.now);
  } finally {
    jest.useRealTimers();
  }
});

test('a labelled manual build that throws still reports the routing build and fails the run', async () => {
  runUnderLock();
  jest.mocked(buildScheduledAutoRoutingUsageHours).mockResolvedValue({
    ...SUCCESSFUL_ROUTING_RUN,
    built: ['2026-12-14T10:00:00.000Z'],
  });
  jest
    .mocked(buildScheduledManualRequestLabelUsageHours)
    .mockRejectedValue(new Error('labels boom'));

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({
    success: false,
    built: 1,
    failed: [],
    overBudget: [],
    deferred: 0,
    remaining: 0,
    mismatches: 0,
    hoursWithoutTaskCoverage: 0,
    manualLabels: { error: 'labels boom' },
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
    expect(buildScheduledManualRequestLabelUsageHours).not.toHaveBeenCalled();
  }
);

test('an overlapping run skips while the previous run holds the routing lock', async () => {
  jest.mocked(withCronRunLock).mockResolvedValue({ locked: true });

  const response = await GET(request('Bearer fixture-secret'));

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ skipped: 'locked' });
  expect(buildScheduledAutoRoutingUsageHours).not.toHaveBeenCalled();
});
