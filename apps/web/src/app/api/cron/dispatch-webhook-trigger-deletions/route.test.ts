import { NextRequest } from 'next/server';

const cronSecret = 'cron-secret';

beforeEach(() => {
  process.env.CRON_SECRET = cronSecret;
});

const mockSentryLog = jest.fn();
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => mockSentryLog),
}));
jest.mock('@/lib/webhook-agent/trigger-deletion-outbox', () => ({
  dispatchWebhookTriggerDeletions: jest.fn(),
}));

import { dispatchWebhookTriggerDeletions } from '@/lib/webhook-agent/trigger-deletion-outbox';
import { sentryLogger } from '@kilocode/web-shared/lib/utils.server';
import { GET, maxDuration } from './route';

const mockDispatch = jest.mocked(dispatchWebhookTriggerDeletions);
const summary = {
  reclaimed: 1,
  claimed: 3,
  delivered: 2,
  retried: 1,
  failed: 0,
};

function request(authorization?: string) {
  return new NextRequest('https://example.test/api/cron/dispatch-webhook-trigger-deletions', {
    method: 'GET',
    headers: authorization ? { authorization } : {},
  });
}

describe('GET /api/cron/dispatch-webhook-trigger-deletions', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDispatch.mockResolvedValue(summary);
    jest.mocked(sentryLogger).mockReturnValue(mockSentryLog);
  });

  it('bounds the function to 60s', () => {
    expect(maxDuration).toBe(60);
  });

  it.each([
    [undefined, 'Missing authorization header'],
    ['invalid-header', 'Invalid authorization header'],
  ])(
    'rejects requests with a missing or mismatched header (%s) and logs a warning',
    async (authorization, detail) => {
      const response = await GET(request(authorization));

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'Unauthorized' });
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(sentryLogger).toHaveBeenCalledWith('cron', 'warning');
      expect(mockSentryLog).toHaveBeenCalledWith(
        `SECURITY: Invalid CRON job authorization attempt: ${detail}`
      );
    }
  );

  it('dispatches queued trigger deletions when authorized', async () => {
    const response = await GET(request(['Bearer', cronSecret].join(' ')));

    expect(response.status).toBe(200);
    expect(mockDispatch).toHaveBeenCalledTimes(1);
    expect(sentryLogger).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      success: true,
      summary,
      timestamp: expect.any(String),
    });
  });
});
