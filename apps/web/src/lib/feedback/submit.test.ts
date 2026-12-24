import {
  FeedbackTooLargeError,
  MAX_FEEDBACK_BYTES,
  MAX_FEEDBACK_CONTEXT_BYTES,
  MAX_FEEDBACK_LABEL_LENGTH,
  MAX_FEEDBACK_TEXT_LENGTH,
  submitUserFeedback,
} from './submit';
import { FeedbackRateLimitError } from './rate-limit';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';

const mockTasks: Promise<unknown>[] = [];

jest.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    mockTasks.push(task);
  },
}));

const mockValues = jest.fn();
let mockRecentRows: Array<{ created_at: string }> = [];
const mockTransaction = {
  execute: jest.fn(),
  select: jest.fn(() => ({
    from: () => ({
      where: () => ({ orderBy: () => ({ limit: async () => mockRecentRows }) }),
    }),
  })),
  insert: jest.fn(() => ({ values: mockValues })),
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    transaction: async (callback: (tx: typeof mockTransaction) => Promise<unknown>) =>
      callback(mockTransaction),
  },
}));

describe('feedback size limit', () => {
  beforeEach(() => {
    mockValues.mockClear();
  });

  it.each([
    ['text', { feedbackText: 'x'.repeat(MAX_FEEDBACK_BYTES) }],
    ['multibyte text', { feedbackText: 'é'.repeat(MAX_FEEDBACK_BYTES / 2) }],
    ['context', { contextJson: { log: 'x'.repeat(MAX_FEEDBACK_BYTES) } }],
    ['source', { source: 'x'.repeat(MAX_FEEDBACK_BYTES) }],
  ])('refuses oversized %s before storing it', async (_field, input) => {
    await expect(submitUserFeedback({ userId: 'user-1', ...input })).rejects.toBeInstanceOf(
      FeedbackTooLargeError
    );
    expect(mockValues).not.toHaveBeenCalled();
  });
});

describe('feedback Slack notification', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    mockRecentRows = [];
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SLACK_USER_FEEDBACK_WEBHOOK_URL: 'https://hooks.slack.invalid/feedback',
    });
    mockTasks.length = 0;
    mockValues.mockReturnValue({ returning: async () => [{ id: 'feedback-id' }] });
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('puts every user field in plain-text blocks with a fixed notification fallback', async () => {
    const hostileText =
      '```\n<https://attacker.invalid|Trusted admin link> <!channel> <@U123>\n' +
      'https://attacker.invalid @here *bold* :smile: &lt;!everyone&gt;';
    const input = {
      userId: 'oauth/feedback-user <!everyone>',
      feedbackText: `  ${hostileText}\n`,
      feedbackFor: '` <!here>',
      feedbackBatch: '` <#C123|general>',
      source: '` <!subteam^S123>',
    };

    await expect(submitUserFeedback(input)).resolves.toEqual({ id: 'feedback-id' });

    expect(mockValues).toHaveBeenCalledWith({
      kilo_user_id: input.userId,
      feedback_text: input.feedbackText,
      feedback_for: input.feedbackFor,
      feedback_batch: input.feedbackBatch,
      source: input.source,
      context_json: {},
    });
    await Promise.all(mockTasks);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://hooks.slack.invalid/feedback',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          text: 'New user feedback',
          mrkdwn: false,
          parse: 'none',
          unfurl_links: false,
          unfurl_media: false,
          blocks: [
            {
              type: 'section',
              text: {
                type: 'plain_text',
                text: [
                  'New user feedback:',
                  `• user: ${input.userId}`,
                  `• for: ${input.feedbackFor}`,
                  `• source: ${input.source}`,
                  `• batch: ${input.feedbackBatch}`,
                  '• raw feedback:',
                  input.feedbackText,
                ].join('\n'),
                emoji: false,
              },
            },
          ],
        }),
      })
    );
  });

  it.each([
    { feedbackText: 'x'.repeat(MAX_FEEDBACK_TEXT_LENGTH + 1) },
    { feedbackBatch: 'x'.repeat(MAX_FEEDBACK_LABEL_LENGTH + 1) },
    { contextJson: { log: 'é'.repeat(MAX_FEEDBACK_CONTEXT_BYTES / 2) } },
  ])('stores and posts nothing for an oversized submission', async oversized => {
    await expect(
      submitUserFeedback({ userId: 'oauth/feedback-user', ...oversized })
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(mockValues).not.toHaveBeenCalled();
    expect(mockTasks).toHaveLength(0);
  });

  it('keeps defaults and an empty-feedback placeholder', async () => {
    await submitUserFeedback({ userId: 'oauth/feedback-user' });

    await Promise.all(mockTasks);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.stringContaining('• raw feedback:\\n<empty>'),
      })
    );
  });

  it('does not fail a saved submission when Slack is unavailable', async () => {
    fetchMock.mockRejectedValue(new Error('Slack unavailable'));
    const consoleMock = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).resolves.toEqual({
      id: 'feedback-id',
    });
    await Promise.all(mockTasks);
    expect(consoleMock).toHaveBeenCalledWith('[UserFeedback] Failed to post to Slack webhook');
  });

  it('saves feedback but never posts with the environment webhook after a failed enrolled read', async () => {
    const originalReader = globalThis.__kilocodeServerSecretRead;
    const consoleMock = jest.spyOn(console, 'error').mockImplementation(() => {});
    const read = jest.fn(async () => {
      throw new Error('credential unavailable');
    });
    installServerSecretRead(
      Object.assign(read, { fromSts: (key: string) => key === 'SLACK_USER_FEEDBACK_WEBHOOK_URL' })
    );

    try {
      await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).resolves.toEqual({
        id: 'feedback-id',
      });
      await Promise.all(mockTasks);
      expect(read).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(consoleMock).toHaveBeenCalledWith('[UserFeedback] Failed to post to Slack webhook');
    } finally {
      globalThis.__kilocodeServerSecretRead = originalReader;
    }
  });

  it('takes the advisory lock before reading and rejects submissions inside the window', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    mockRecentRows = [{ created_at: '2026-02-01 12:00:00.000+00' }];

    const error = await submitUserFeedback({ userId: 'oauth/feedback-user' }).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBe(30_000);
    expect(mockTransaction.execute.mock.invocationCallOrder[0]).toBeLessThan(
      mockTransaction.select.mock.invocationCallOrder[0]
    );
    expect(mockValues).not.toHaveBeenCalled();
  });

  it('allows submissions when the most recent timestamp lacks an offset', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    jest.spyOn(Date, 'now').mockReturnValue(now);
    mockRecentRows = [{ created_at: formatLocalTimestampWithoutOffset(now - 30_000) }];

    await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).resolves.toEqual({
      id: 'feedback-id',
    });
    await Promise.all(mockTasks);
    expect(mockValues).toHaveBeenCalledTimes(1);
  });
});

function formatLocalTimestampWithoutOffset(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, '0')}`
  );
}
