const mockOnConflictDoUpdate = jest.fn<Promise<void>, [unknown]>();
const mockValues = jest.fn(() => ({ onConflictDoUpdate: mockOnConflictDoUpdate }));
const mockInsert = jest.fn(() => ({ values: mockValues }));
const mockCaptureException = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { insert: () => mockInsert() },
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));
jest.mock('next/server', () => ({ after: jest.fn() }));

import { recordBotRequestCloudAgentSession } from '@/lib/bot/request-logging';

const params = {
  botRequestId: '00000000-0000-4000-8000-000000000001',
  spawnGroupId: '00000000-0000-4000-8000-000000000002',
  cloudAgentSessionId: 'session-1',
};

describe('recordBotRequestCloudAgentSession', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockOnConflictDoUpdate.mockReset();
  });

  it('retries once when a transient insert failure occurs', async () => {
    mockOnConflictDoUpdate
      .mockRejectedValueOnce(new Error('transient connection failure'))
      .mockResolvedValueOnce(undefined);

    await recordBotRequestCloudAgentSession(params);

    expect(mockOnConflictDoUpdate).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('captures and propagates an insert failure after retrying', async () => {
    const error = new Error('database unavailable');
    mockOnConflictDoUpdate.mockRejectedValue(error);

    await expect(recordBotRequestCloudAgentSession(params)).rejects.toThrow('database unavailable');

    expect(mockOnConflictDoUpdate).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledWith(
      error,
      expect.objectContaining({
        tags: { component: 'bot-request-log', op: 'record-child-session' },
      })
    );
  });
});
