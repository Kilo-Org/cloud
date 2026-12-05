import { NextRequest } from 'next/server';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@/lib/maintenance-notices', () => ({
  dispatchMaintenanceNotices: jest.fn(),
}));
const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
}));

import { dispatchMaintenanceNotices } from '@/lib/maintenance-notices';
import { GET, maxDuration } from './route';

const mockDispatch = jest.mocked(dispatchMaintenanceNotices);

function request(secret: string): NextRequest {
  return new NextRequest('http://localhost:3000/api/cron/maintenance-notices', {
    headers: { authorization: `Bearer ${secret}` },
  });
}

describe('GET /api/cron/maintenance-notices', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDispatch.mockResolvedValue({
      windowsMarkedCompleted: 1,
      noticeWindows: 2,
      noticesSent: 3,
      noticesSkipped: 0,
      noticesFailed: 0,
      cancellationWindows: 1,
      cancellationsSent: 1,
      cancellationsSkipped: 0,
      cancellationsFailed: 0,
      batchLimitReached: false,
    });
  });

  test('rejects invalid cron authorization', async () => {
    const response = await GET(request('wrong-secret'));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  test('runs the sweep and reports its summary', async () => {
    const response = await GET(request('cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      success: true,
      summary: { noticesSent: 3, cancellationsSent: 1 },
    });
    expect(mockDispatch).toHaveBeenCalledWith(expect.any(Date));
    expect(mockSentryLog).toHaveBeenCalledWith(
      'Maintenance notice sweep completed',
      expect.objectContaining({ noticesSent: 3 })
    );
  });

  test('exports a bounded function duration', () => {
    expect(maxDuration).toBe(300);
  });
});
