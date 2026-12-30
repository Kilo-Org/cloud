beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@/lib/usage-partitions', () => ({
  provisionAutoRoutingSessionHourlyPartitions: jest.fn(),
  provisionComputeUsageChargePartitions: jest.fn(),
  provisionEnkryptUsagePartitions: jest.fn(),
  provisionExaUsageLogPartitions: jest.fn(),
  provisionManualRequestLabelPartitions: jest.fn(),
  provisionMicrodollarUsagePartitions: jest.fn(),
  provisionUsageDailyPartitions: jest.fn(),
  provisionUsageHourlyPartitions: jest.fn(),
}));

import { captureException } from '@sentry/nextjs';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  provisionAutoRoutingSessionHourlyPartitions,
  provisionComputeUsageChargePartitions,
  provisionEnkryptUsagePartitions,
  provisionExaUsageLogPartitions,
  provisionManualRequestLabelPartitions,
  provisionMicrodollarUsagePartitions,
  provisionUsageDailyPartitions,
  provisionUsageHourlyPartitions,
} from '@/lib/usage-partitions';
import { GET } from './route';

describe('GET /api/cron/usage-partition-maintenance', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.mocked(provisionExaUsageLogPartitions).mockResolvedValue({
      created: ['exa_usage_log_2026_11'],
      errors: [],
    });
    jest.mocked(provisionComputeUsageChargePartitions).mockResolvedValue({
      created: ['compute_usage_charge_2026_11'],
      errors: [],
    });
    jest.mocked(provisionEnkryptUsagePartitions).mockResolvedValue({
      created: ['enkrypt_usage_v2_2026_11'],
      errors: [],
    });
    jest.mocked(provisionMicrodollarUsagePartitions).mockResolvedValue({
      created: ['microdollar_usage_v2_2026_11'],
      errors: [],
    });
    jest.mocked(provisionManualRequestLabelPartitions).mockResolvedValue({
      created: ['manual_request_labels_2026_11'],
      errors: [],
    });
    jest.mocked(provisionUsageHourlyPartitions).mockResolvedValue({
      created: ['usage_hourly_2026_11'],
      errors: [],
    });
    jest.mocked(provisionUsageDailyPartitions).mockResolvedValue({
      created: ['usage_daily_2026_11'],
      errors: [],
    });
    jest.mocked(provisionAutoRoutingSessionHourlyPartitions).mockResolvedValue({
      created: ['auto_routing_session_hourly_2026_11'],
      errors: [],
    });
  });

  afterEach(() => jest.restoreAllMocks());

  test.each([undefined, 'Bearer wrong-secret'])('rejects unauthorized requests: %s', async auth => {
    const response = await GET(
      new Request('http://localhost/api/cron/usage-partition-maintenance', {
        headers: auth ? { authorization: auth } : {},
      })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(provisionExaUsageLogPartitions).not.toHaveBeenCalled();
    expect(provisionComputeUsageChargePartitions).not.toHaveBeenCalled();
    expect(provisionEnkryptUsagePartitions).not.toHaveBeenCalled();
    expect(provisionMicrodollarUsagePartitions).not.toHaveBeenCalled();
    expect(provisionManualRequestLabelPartitions).not.toHaveBeenCalled();
    expect(provisionUsageHourlyPartitions).not.toHaveBeenCalled();
    expect(provisionUsageDailyPartitions).not.toHaveBeenCalled();
    expect(provisionAutoRoutingSessionHourlyPartitions).not.toHaveBeenCalled();
  });

  test('provisions all usage ledgers and includes their partitions in the response', async () => {
    const response = await GET(
      new Request('http://localhost/api/cron/usage-partition-maintenance', {
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    expect(provisionExaUsageLogPartitions).toHaveBeenCalledWith(db);
    expect(provisionComputeUsageChargePartitions).toHaveBeenCalledWith(db);
    expect(provisionEnkryptUsagePartitions).toHaveBeenCalledWith(db);
    expect(provisionMicrodollarUsagePartitions).toHaveBeenCalledWith(db);
    expect(provisionManualRequestLabelPartitions).toHaveBeenCalledWith(db);
    expect(provisionUsageHourlyPartitions).toHaveBeenCalledWith(db);
    expect(provisionUsageDailyPartitions).toHaveBeenCalledWith(db);
    expect(provisionAutoRoutingSessionHourlyPartitions).toHaveBeenCalledWith(db);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      created: [
        'exa_usage_log_2026_11',
        'compute_usage_charge_2026_11',
        'enkrypt_usage_v2_2026_11',
        'microdollar_usage_v2_2026_11',
        'manual_request_labels_2026_11',
        'usage_hourly_2026_11',
        'usage_daily_2026_11',
        'auto_routing_session_hourly_2026_11',
      ],
      errors: [],
    });
    expect(captureException).not.toHaveBeenCalled();
  });

  test('reports errors from every ledger while retaining successfully provisioned partitions', async () => {
    const exaError = new Error('Exa partition failed');
    const chargeError = new Error('compute partition failed');
    const enkryptError = 'Enkrypt partition failed';
    const microdollarError = new Error('microdollar usage partition failed');
    const usageHourlyError = new Error('hourly usage partition failed');
    const usageDailyError = new Error('daily usage partition failed');
    const sessionHourlyError = new Error('session partition failed');
    jest.mocked(provisionExaUsageLogPartitions).mockResolvedValue({
      created: ['exa_usage_log_2026_11'],
      errors: [{ name: 'exa_usage_log_2026_12', error: exaError }],
    });
    jest.mocked(provisionComputeUsageChargePartitions).mockResolvedValue({
      created: ['compute_usage_charge_2026_11'],
      errors: [{ name: 'compute_usage_charge_2026_12', error: chargeError }],
    });
    jest.mocked(provisionEnkryptUsagePartitions).mockResolvedValue({
      created: ['enkrypt_usage_v2_2026_11'],
      errors: [{ name: 'enkrypt_usage_v2_2026_12', error: enkryptError }],
    });
    jest.mocked(provisionMicrodollarUsagePartitions).mockResolvedValue({
      created: ['microdollar_usage_v2_2026_11'],
      errors: [{ name: 'microdollar_usage_v2_2026_12', error: microdollarError }],
    });
    jest.mocked(provisionManualRequestLabelPartitions).mockResolvedValue({
      created: ['manual_request_labels_2026_11'],
      errors: [
        {
          name: 'manual_request_label_attempts_2026_11',
          error: new Error('attempt partition failed'),
        },
      ],
    });
    jest.mocked(provisionUsageHourlyPartitions).mockResolvedValue({
      created: ['usage_hourly_2026_11'],
      errors: [{ name: 'usage_hourly_2026_12', error: usageHourlyError }],
    });
    jest.mocked(provisionUsageDailyPartitions).mockResolvedValue({
      created: ['usage_daily_2026_11'],
      errors: [{ name: 'usage_daily_2026_12', error: usageDailyError }],
    });
    jest.mocked(provisionAutoRoutingSessionHourlyPartitions).mockResolvedValue({
      created: ['auto_routing_session_hourly_2026_11'],
      errors: [{ name: 'auto_routing_session_hourly_2026_12', error: sessionHourlyError }],
    });

    const response = await GET(
      new Request('http://localhost/api/cron/usage-partition-maintenance', {
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      success: false,
      created: [
        'exa_usage_log_2026_11',
        'compute_usage_charge_2026_11',
        'enkrypt_usage_v2_2026_11',
        'microdollar_usage_v2_2026_11',
        'manual_request_labels_2026_11',
        'usage_hourly_2026_11',
        'usage_daily_2026_11',
        'auto_routing_session_hourly_2026_11',
      ],
      errors: [
        'Failed to create partition exa_usage_log_2026_12: Exa partition failed',
        'Failed to create partition compute_usage_charge_2026_12: compute partition failed',
        'Failed to create partition enkrypt_usage_v2_2026_12: Enkrypt partition failed',
        'Failed to create partition microdollar_usage_v2_2026_12: microdollar usage partition failed',
        'Failed to create partition manual_request_label_attempts_2026_11: attempt partition failed',
        'Failed to create partition usage_hourly_2026_12: hourly usage partition failed',
        'Failed to create partition usage_daily_2026_12: daily usage partition failed',
        'Failed to create partition auto_routing_session_hourly_2026_12: session partition failed',
      ],
    });
    expect(captureException).toHaveBeenCalledTimes(8);
    expect(captureException).toHaveBeenCalledWith(enkryptError, {
      tags: { source: 'usage-partition-maintenance', partition: 'enkrypt_usage_v2_2026_12' },
    });
    expect(captureException).toHaveBeenCalledWith(microdollarError, {
      tags: { source: 'usage-partition-maintenance', partition: 'microdollar_usage_v2_2026_12' },
    });
  });
});
