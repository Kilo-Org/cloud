import { escapeLiteral } from 'pg';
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
const mockQuery = jest.fn();

jest.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    mockTasks.push(task);
  },
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    $client: {
      query: (...args: unknown[]) => mockQuery(...args),
    },
  },
}));

function successResults(id = 'feedback-id') {
  return [{ rows: [] }, { rows: [{ id, created_at: null, checked_at_ms: null }] }];
}

function refusedResults(createdAt: string, checkedAtMs: number) {
  return [
    { rows: [] },
    { rows: [{ id: null, created_at: createdAt, checked_at_ms: String(checkedAtMs) }] },
  ];
}

function submittedSql(): string {
  expect(mockQuery).toHaveBeenCalledTimes(1);
  return mockQuery.mock.calls[0][0] as string;
}

function exactContextBytes(bytes: number): Record<string, string> {
  const emptyBytes = Buffer.byteLength(JSON.stringify({ log: '' }));
  return { log: 'x'.repeat(bytes - emptyBytes) };
}

describe('feedback submission request', () => {
  beforeEach(() => {
    mockTasks.length = 0;
    mockQuery.mockReset();
    mockQuery.mockResolvedValue(successResults());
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
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts fields and context at their exact per-field boundaries', async () => {
    const input = {
      userId: 'user-1',
      feedbackText: 'x'.repeat(MAX_FEEDBACK_TEXT_LENGTH),
      feedbackFor: 'f'.repeat(MAX_FEEDBACK_LABEL_LENGTH),
      feedbackBatch: 'b'.repeat(MAX_FEEDBACK_LABEL_LENGTH),
      source: 's'.repeat(MAX_FEEDBACK_LABEL_LENGTH),
      contextJson: exactContextBytes(MAX_FEEDBACK_CONTEXT_BYTES),
    };

    await expect(submitUserFeedback(input)).resolves.toEqual({ id: 'feedback-id' });
    expect(submittedSql()).toContain(escapeLiteral(JSON.stringify(input.contextJson)));
    await Promise.all(mockTasks);
  });

  it('refuses one byte over the context boundary with the per-field error', async () => {
    await expect(
      submitUserFeedback({
        userId: 'user-1',
        contextJson: exactContextBytes(MAX_FEEDBACK_CONTEXT_BYTES + 1),
      })
    ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('accepts a submission at the exact aggregate boundary and refuses one byte over', async () => {
    const contextJson = exactContextBytes(MAX_FEEDBACK_CONTEXT_BYTES);
    const base = { userId: '', feedbackText: 'x'.repeat(MAX_FEEDBACK_TEXT_LENGTH), contextJson };
    const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
    const atLimit = { ...base, userId: 'u'.repeat(MAX_FEEDBACK_BYTES - baseBytes) };

    expect(Buffer.byteLength(JSON.stringify(atLimit), 'utf8')).toBe(MAX_FEEDBACK_BYTES);
    await expect(submitUserFeedback(atLimit)).resolves.toEqual({ id: 'feedback-id' });
    mockQuery.mockClear();

    await expect(
      submitUserFeedback({ ...atLimit, userId: `${atLimit.userId}u` })
    ).rejects.toBeInstanceOf(FeedbackTooLargeError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('keeps aggregate size precedence over per-field limits', async () => {
    await expect(
      submitUserFeedback({
        userId: 'u'.repeat(20_000),
        feedbackText: 'x'.repeat(MAX_FEEDBACK_TEXT_LENGTH),
        contextJson: exactContextBytes(MAX_FEEDBACK_CONTEXT_BYTES + 1),
      })
    ).rejects.toBeInstanceOf(FeedbackTooLargeError);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['user id', { userId: 'user\u0000-1' }],
    ['feedback text', { feedbackText: 'text\u0000' }],
    ['feedback label', { feedbackFor: 'for\u0000' }],
  ])('rejects NUL bytes in the %s before issuing SQL', async (_field, input) => {
    await expect(submitUserFeedback({ userId: 'user-1', ...input })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('escapes quoted and multibyte literals into one database request', async () => {
    const input = {
      userId: `user-'café-🚀-"; DROP TABLE user_feedback; --`,
      feedbackText: `line one\nline 'two' \\ "quoted" café 🚀`,
      feedbackFor: `for' \\ é`,
      feedbackBatch: `batch' 🚀`,
      source: `source' "`,
      contextJson: { message: `context ' " \\\n café 🚀`, nested: { count: 2 } },
    };

    await expect(submitUserFeedback(input)).resolves.toEqual({ id: 'feedback-id' });

    const sqlText = submittedSql();
    const expectedContext = JSON.stringify(input.contextJson);
    for (const value of [
      input.userId,
      input.feedbackText,
      input.feedbackFor,
      input.feedbackBatch,
      input.source,
      expectedContext,
    ]) {
      expect(sqlText).toContain(escapeLiteral(value));
    }
    expect(sqlText.match(/INSERT INTO "user_feedback"/g)).toHaveLength(1);
    await Promise.all(mockTasks);
  });

  it('locks before reading and conditionally inserting in a single database request', async () => {
    await submitUserFeedback({
      userId: 'oauth/feedback-user',
      feedbackText: 'feedback',
      contextJson: { key: 'value' },
    });

    const sqlText = submittedSql();
    const lockIndex = sqlText.indexOf('SELECT pg_advisory_xact_lock');
    const readIndex = sqlText.indexOf('WITH "latest" AS MATERIALIZED');
    const insertIndex = sqlText.indexOf('INSERT INTO "user_feedback"');
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(readIndex).toBeGreaterThan(lockIndex);
    expect(insertIndex).toBeGreaterThan(readIndex);
    expect(sqlText).toContain('WHERE NOT EXISTS');
    expect(sqlText).toContain('clock_timestamp()');
    await Promise.all(mockTasks);
  });
});

describe('feedback Slack notification', () => {
  let fetchMock: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue(successResults());
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SLACK_USER_FEEDBACK_WEBHOOK_URL: 'https://hooks.slack.invalid/feedback',
    });
    mockTasks.length = 0;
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

    const sqlText = submittedSql();
    expect(sqlText).toContain(escapeLiteral(input.userId));
    expect(sqlText).toContain(escapeLiteral(input.feedbackText));
    expect(sqlText).toContain(escapeLiteral(input.feedbackFor));
    expect(sqlText).toContain(escapeLiteral(input.feedbackBatch));
    expect(sqlText).toContain(escapeLiteral(input.source));
    expect(sqlText).toContain(escapeLiteral('{}'));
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
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockTasks).toHaveLength(0);
  });

  it('keeps defaults and an empty-feedback placeholder', async () => {
    await submitUserFeedback({ userId: 'oauth/feedback-user' });

    const sqlText = submittedSql();
    expect(sqlText).toContain(escapeLiteral(''));
    expect(sqlText).toContain(escapeLiteral('unknown'));
    expect(sqlText).toContain(escapeLiteral('{}'));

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

  it('takes the advisory lock first and rejects submissions inside the window with the retry duration', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    mockQuery.mockResolvedValue(refusedResults('2026-02-01 12:00:00.000+00', now));

    const error = await submitUserFeedback({ userId: 'oauth/feedback-user' }).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBe(30_000);
    const sqlText = submittedSql();
    expect(sqlText.indexOf('SELECT pg_advisory_xact_lock')).toBeLessThan(
      sqlText.indexOf('WITH "latest" AS MATERIALIZED')
    );
    await Promise.all(mockTasks);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('preserves the millisecond boundary for rate-limit refusals', async () => {
    const now = Date.parse('2026-02-01T12:00:59.999Z');
    mockQuery.mockResolvedValue(refusedResults('2026-02-01 12:00:00.000+00', now));

    const error = await submitUserFeedback({ userId: 'oauth/feedback-user' }).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows a submission when the most recent timestamp is exactly at the window boundary', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    mockQuery.mockResolvedValue(successResultsWithExisting('2026-02-01 11:59:30.000+00', now));

    await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).resolves.toEqual({
      id: 'feedback-id',
    });
    await Promise.all(mockTasks);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('clamps a future timestamp retry duration to the full window', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    mockQuery.mockResolvedValue(refusedResults(new Date(now + 30_000).toISOString(), now));

    const error = await submitUserFeedback({ userId: 'oauth/feedback-user' }).then(
      () => null,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBe(60_000);
  });

  it('allows submissions when the most recent timestamp lacks an offset', async () => {
    const now = Date.parse('2026-02-01T12:00:30.000Z');
    mockQuery.mockResolvedValue(
      successResultsWithExisting(formatLocalTimestampWithoutOffset(now - 30_000), now)
    );

    await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).resolves.toEqual({
      id: 'feedback-id',
    });
    await Promise.all(mockTasks);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not notify Slack when the database insert fails', async () => {
    mockQuery.mockRejectedValue(new Error('insert failed'));

    await expect(submitUserFeedback({ userId: 'oauth/feedback-user' })).rejects.toThrow(
      'insert failed'
    );
    expect(mockTasks).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function successResultsWithExisting(createdAt: string, checkedAtMs: number) {
  return [
    { rows: [] },
    { rows: [{ id: 'feedback-id', created_at: createdAt, checked_at_ms: String(checkedAtMs) }] },
  ];
}

function formatLocalTimestampWithoutOffset(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, '0')}`
  );
}
