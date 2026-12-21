import { NextRequest } from 'next/server';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

afterEach(() => {
  globalThis.__kilocodeServerSecretRead = undefined;
});

jest.mock('@/lib/auth/dispatch-device-session-realtime-closes', () => ({
  dispatchQueuedDeviceSessionRealtimeCloses: jest.fn(),
}));

import { dispatchQueuedDeviceSessionRealtimeCloses } from '@/lib/auth/dispatch-device-session-realtime-closes';
import { GET, maxDuration } from './route';

const mockDispatch = jest.mocked(dispatchQueuedDeviceSessionRealtimeCloses);

describe('GET /api/cron/dispatch-device-session-realtime-closes', () => {
  it('bounds the function to 60s', () => {
    expect(maxDuration).toBe(60);
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects unauthorized requests without a valid cron secret', async () => {
    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/dispatch-device-session-realtime-closes', {
        method: 'GET',
      })
    );

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('answers a retryable 503 without dispatching when the cron secret cannot be read', async () => {
    installServerSecretRead(Object.assign(async () => '', { fromSts: () => true }));

    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/dispatch-device-session-realtime-closes', {
        method: 'GET',
        headers: { authorization: 'Bearer cron-secret' },
      })
    );

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(mockDispatch).not.toHaveBeenCalled();
  });

  it('dispatches queued realtime closes when authorized', async () => {
    mockDispatch.mockResolvedValue({
      reclaimed: 1,
      claimed: 3,
      delivered: 2,
      retried: 1,
      failed: 0,
      deliveredPurged: 4,
      failedPurged: 1,
    });

    const response = await GET(
      new NextRequest('http://localhost:3000/api/cron/dispatch-device-session-realtime-closes', {
        method: 'GET',
        headers: {
          authorization: 'Bearer cron-secret',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        success: true,
        summary: {
          reclaimed: 1,
          claimed: 3,
          delivered: 2,
          retried: 1,
          failed: 0,
          deliveredPurged: 4,
          failedPurged: 1,
        },
        timestamp: expect.any(String),
      })
    );
  });
});
