beforeEach(() => {
  process.env.CRON_SECRET = 'cron-secret';
});

jest.mock('@kilocode/worker-utils/scheduled-job-observability', () => ({
  createScheduledJobRun: jest.fn(() => ({ runId: 'run-id' })),
  buildScheduledJobSuccessEvent: jest.fn((_run, fields) => ({ outcome: 'succeeded', ...fields })),
  buildScheduledJobFailureEvent: jest.fn((_run, error) => ({
    outcome: 'failed',
    exception_name: error instanceof Error ? error.name : 'UnknownError',
  })),
  emitScheduledJobEvent: jest.fn(),
}));

jest.mock('@/lib/auth/native-admission', () => ({
  cleanupExpiredAdmissionChallenges: jest.fn(),
}));
jest.mock('@/lib/auth/purpose-email-code', () => ({
  cleanupExpiredMagicLinkTokens: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  sentryLogger: jest.fn(() => jest.fn()),
}));

import { cleanupExpiredAdmissionChallenges } from '@/lib/auth/native-admission';
import { cleanupExpiredMagicLinkTokens } from '@/lib/auth/purpose-email-code';
import { emitScheduledJobEvent } from '@kilocode/worker-utils/scheduled-job-observability';
import { GET, maxDuration } from './route';

const mockEmitScheduledJobEvent = jest.mocked(emitScheduledJobEvent);

function makeRequest(authorization?: string) {
  return new Request('https://example.test/api/cron/cleanup-auth-tokens', {
    headers: authorization ? { authorization } : undefined,
  });
}

describe('GET /api/cron/cleanup-auth-tokens', () => {
  beforeEach(() => jest.clearAllMocks());

  it('exports maxDuration of 300 seconds', () => {
    expect(maxDuration).toBe(300);
  });

  it('rejects requests without the cron secret and runs no sweeps', async () => {
    const response = await GET(makeRequest('Bearer not-the-secret'));

    expect(response.status).toBe(401);
    expect(cleanupExpiredAdmissionChallenges).not.toHaveBeenCalled();
    expect(cleanupExpiredMagicLinkTokens).not.toHaveBeenCalled();
    expect(mockEmitScheduledJobEvent).not.toHaveBeenCalled();
  });

  it('sweeps both auth token tables and emits the scheduled job success event', async () => {
    jest.mocked(cleanupExpiredAdmissionChallenges).mockResolvedValue(4);
    jest.mocked(cleanupExpiredMagicLinkTokens).mockResolvedValue(9);

    const response = await GET(makeRequest('Bearer cron-secret'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(
      expect.objectContaining({
        success: true,
        deletedAdmissionChallenges: 4,
        deletedMagicLinkTokens: 9,
      })
    );
    expect(cleanupExpiredAdmissionChallenges).toHaveBeenCalledTimes(1);
    expect(cleanupExpiredMagicLinkTokens).toHaveBeenCalledTimes(1);
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'succeeded',
      deleted_admission_challenge_count: 4,
      deleted_magic_link_token_count: 9,
    });
  });

  it('emits one failure event then rethrows a cleanup error', async () => {
    jest.mocked(cleanupExpiredAdmissionChallenges).mockResolvedValue(0);
    jest.mocked(cleanupExpiredMagicLinkTokens).mockRejectedValue(new Error('sweep failed'));

    await expect(GET(makeRequest('Bearer cron-secret'))).rejects.toThrow('sweep failed');
    expect(mockEmitScheduledJobEvent).toHaveBeenCalledWith({
      outcome: 'failed',
      exception_name: 'Error',
    });
  });
});
