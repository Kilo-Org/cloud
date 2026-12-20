import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});
jest.mock('@/lib/spend-alerts/delivery', () => ({
  drainPendingSpendAlertDeliveries: jest.fn(),
  pruneTerminalSpendAlertDeliveries: jest.fn(),
  spendAlertDeliveryDeps: { sendEmail: jest.fn(), dispatchPush: jest.fn() },
}));
const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
}));

import {
  drainPendingSpendAlertDeliveries,
  pruneTerminalSpendAlertDeliveries,
} from '@/lib/spend-alerts/delivery';
import { GET, maxDuration } from './route';

const mockDrainPendingSpendAlertDeliveries = jest.mocked(drainPendingSpendAlertDeliveries);
const mockPruneTerminalSpendAlertDeliveries = jest.mocked(pruneTerminalSpendAlertDeliveries);

function request(secret: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/cron/drain-spend-alert-deliveries', {
    headers: { authorization: `Bearer ${secret}` },
  });
}

describe('GET /api/cron/drain-spend-alert-deliveries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDrainPendingSpendAlertDeliveries.mockResolvedValue({
      claimed: 3,
      delivered: 3,
      failed: [],
    });
    mockPruneTerminalSpendAlertDeliveries.mockResolvedValue({
      sentPruned: 0,
      failedPruned: 0,
    });
  });

  test('rejects invalid cron authorization', async () => {
    const response = await GET(request('wrong-secret'));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockDrainPendingSpendAlertDeliveries).not.toHaveBeenCalled();
  });

  test('drains with a bounded limit and reports the claimed/delivered/failed summary', async () => {
    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      partialFailure: false,
      summary: { claimed: 3, delivered: 3, failed: 0, sentPruned: 0, failedPruned: 0 },
    });
    expect(mockDrainPendingSpendAlertDeliveries).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { limit: 50 }
    );
    expect(mockSentryLog).toHaveBeenCalledWith(
      'Spend alert delivery drain completed',
      expect.objectContaining({ claimed: 3, delivered: 3, failed: 0 })
    );
  });

  test('surfaces partialFailure when a delivery fails', async () => {
    mockDrainPendingSpendAlertDeliveries.mockResolvedValue({
      claimed: 3,
      delivered: 2,
      failed: [
        {
          deliveryId: '00000000-0000-4000-8000-000000000001',
          channel: 'email',
          error: 'spend_alert_email_delivery_failed',
        },
      ],
    });

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      success: false,
      partialFailure: true,
      summary: { claimed: 3, delivered: 2, failed: 1 },
    });
    expect(mockSentryLog).toHaveBeenCalledWith(
      'Spend alert delivery completed with partial failures',
      expect.objectContaining({ failedCount: 1 })
    );
  });

  test('reports pruned delivery counts in the cron summary', async () => {
    mockPruneTerminalSpendAlertDeliveries.mockResolvedValue({
      sentPruned: 4,
      failedPruned: 2,
    });

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      partialFailure: false,
      summary: { claimed: 3, delivered: 3, failed: 0, sentPruned: 4, failedPruned: 2 },
    });
    expect(mockSentryLog).toHaveBeenCalledWith(
      'Spend alert delivery drain completed',
      expect.objectContaining({ sentPruned: 4, failedPruned: 2 })
    );
  });

  test('logs prune failures without losing the delivery summary', async () => {
    mockPruneTerminalSpendAlertDeliveries.mockRejectedValue(new Error('prune unavailable'));

    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      partialFailure: false,
      summary: { claimed: 3, delivered: 3, failed: 0, sentPruned: 0, failedPruned: 0 },
    });
    expect(mockSentryLog).toHaveBeenCalledWith('Spend alert delivery prune failed', {
      error: 'prune unavailable',
    });
    expect(mockSentryLog).toHaveBeenCalledWith(
      'Spend alert delivery drain completed',
      expect.objectContaining({ claimed: 3, delivered: 3, failed: 0 })
    );
  });

  test('exports a bounded function duration', () => {
    expect(maxDuration).toBe(300);
  });
});
