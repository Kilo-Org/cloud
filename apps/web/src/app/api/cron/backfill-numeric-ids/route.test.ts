import {
  backfillOrganizationNumericIdBatch,
  backfillUserNumericIdBatch,
} from '@/lib/backfills/numeric-ids';
import { GET, maxDuration } from './route';

jest.mock('@/lib/backfills/numeric-ids', () => ({
  backfillOrganizationNumericIdBatch: jest.fn(),
  backfillUserNumericIdBatch: jest.fn(),
}));

function request(authorization?: string) {
  return new Request('http://localhost/api/cron/backfill-numeric-ids', {
    headers: authorization === undefined ? {} : { authorization },
  });
}

function loggedEvent(log: jest.SpyInstance): unknown {
  expect(log).toHaveBeenCalledTimes(1);
  return JSON.parse(String(log.mock.calls[0][0]));
}

let info: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.CRON_SECRET = 'cron-secret';
  info = jest.spyOn(console, 'info').mockImplementation(() => {});
  error = jest.spyOn(console, 'error').mockImplementation(() => {});
  jest
    .mocked(backfillOrganizationNumericIdBatch)
    .mockResolvedValue({ processed: 12, remaining: false });
  jest.mocked(backfillUserNumericIdBatch).mockResolvedValue({ processed: 50_000, remaining: true });
});

afterEach(() => jest.restoreAllMocks());

test.each([undefined, 'Bearer wrong', 'cron-secret'])(
  'rejects unauthorized cron requests: %p',
  async authorization => {
    expect((await GET(request(authorization))).status).toBe(401);
    expect(backfillUserNumericIdBatch).not.toHaveBeenCalled();
  }
);

test('runs both backfills against one deadline and reports progress', async () => {
  const before = Date.now();
  const response = await GET(request('Bearer cron-secret'));

  expect(response.status).toBe(200);
  const { deadlineAt } = jest.mocked(backfillUserNumericIdBatch).mock.calls[0][0];
  expect(jest.mocked(backfillOrganizationNumericIdBatch).mock.calls[0][0].deadlineAt).toBe(
    deadlineAt
  );
  expect(deadlineAt - before).toBeLessThanOrEqual(maxDuration * 1000 - 60_000);
  expect(loggedEvent(info)).toMatchObject({
    event_name: 'scheduled_job.completed',
    job_name: 'web.backfill_numeric_ids',
    outcome: 'succeeded',
    organization_numeric_id_processed_count: 12,
    organization_numeric_id_remaining: false,
    user_numeric_id_processed_count: 50_000,
    user_numeric_id_remaining: true,
    failed_count: 0,
  });
  expect(error).not.toHaveBeenCalled();
});

test('still runs the user backfill when the organization backfill fails', async () => {
  const driverError = Object.assign(new Error('synthetic sensitive detail'), { code: '40001' });
  jest
    .mocked(backfillOrganizationNumericIdBatch)
    .mockRejectedValue(new Error('query failed', { cause: driverError }));

  const response = await GET(request('Bearer cron-secret'));

  expect(response.status).toBe(500);
  expect(backfillUserNumericIdBatch).toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith('Numeric id backfill failed', {
    backfill: 'organization_numeric_id',
    exception_name: 'Error',
    database_error_code: '40001',
  });
  const event = jest
    .mocked(console.error)
    .mock.calls.map(([message]) => String(message))
    .find(message => message.includes('web.backfill_numeric_ids'));
  expect(JSON.parse(event ?? '{}')).toMatchObject({
    outcome: 'failed',
    failed_backfills: 'organization_numeric_id',
    user_numeric_id_processed_count: 50_000,
  });
  expect(JSON.stringify(jest.mocked(console.error).mock.calls)).not.toContain(
    'synthetic sensitive'
  );
});
