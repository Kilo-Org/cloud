import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { user_feedback } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { FeedbackRateLimitError } from './rate-limit';
import { submitUserFeedback } from './submit';

const mockTasks: Promise<unknown>[] = [];
const originalSlackWebhook = process.env.SLACK_USER_FEEDBACK_WEBHOOK_URL;

jest.mock('@vercel/functions', () => ({
  waitUntil: (task: Promise<unknown>) => {
    mockTasks.push(task);
  },
}));

beforeAll(() => {
  delete process.env.SLACK_USER_FEEDBACK_WEBHOOK_URL;
});

afterAll(() => {
  if (originalSlackWebhook === undefined) {
    delete process.env.SLACK_USER_FEEDBACK_WEBHOOK_URL;
  } else {
    process.env.SLACK_USER_FEEDBACK_WEBHOOK_URL = originalSlackWebhook;
  }
});

afterEach(async () => {
  await Promise.all(mockTasks.splice(0));
  jest.restoreAllMocks();
  await cleanupDbForTest();
});

async function waitForUngrantedAdvisoryLock(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await db.$client.query<{ waiting: number }>(
      "SELECT COUNT(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
    );
    if ((result.rows[0]?.waiting ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for the submission to wait on the advisory lock');
}

describe('submitUserFeedback integration', () => {
  it('stores quoted and multibyte feedback with the serialized context in one row', async () => {
    const user = await insertTestUser({ id: `feedback-user-'café-🚀-${randomUUID()}` });
    const input = {
      userId: user.id,
      feedbackText: `line one\nline 'two' \\ "quoted" café 🚀`,
      feedbackFor: `for' \\ é`,
      feedbackBatch: `batch' 🚀`,
      source: `source' "`,
      contextJson: { message: `context ' " \\\n café 🚀`, nested: { count: 2 } },
    };

    const result = await submitUserFeedback(input);
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/i);

    const rows = await db
      .select()
      .from(user_feedback)
      .where(eq(user_feedback.kilo_user_id, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: result.id,
      kilo_user_id: input.userId,
      feedback_text: input.feedbackText,
      feedback_for: input.feedbackFor,
      feedback_batch: input.feedbackBatch,
      source: input.source,
      context_json: input.contextJson,
    });
  });

  it('serializes waiting submissions so a preceding commit is observed after the lock is released', async () => {
    const user = await insertTestUser();
    const holder = await db.$client.connect();
    let pending: Promise<{ id: string }> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtext($1::text), hashtext($2::text))', [
        'user_feedback_rate_limit',
        user.id,
      ]);
      await holder.query(
        'INSERT INTO user_feedback (kilo_user_id, feedback_text) VALUES ($1, $2)',
        [user.id, 'preceding submission']
      );

      pending = submitUserFeedback({ userId: user.id, feedbackText: 'waiting submission' });
      await waitForUngrantedAdvisoryLock();
      await holder.query('COMMIT');

      await expect(pending).rejects.toBeInstanceOf(FeedbackRateLimitError);
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }

    const rows = await db
      .select()
      .from(user_feedback)
      .where(eq(user_feedback.kilo_user_id, user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.feedback_text).toBe('preceding submission');
  });

  it('keeps rolling windows independent per user', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    await db.insert(user_feedback).values({
      kilo_user_id: first.id,
      feedback_text: 'recent',
      created_at: new Date().toISOString(),
    });

    await expect(
      submitUserFeedback({ userId: second.id, feedbackText: 'other user' })
    ).resolves.toMatchObject({ id: expect.any(String) });

    const error = await submitUserFeedback({ userId: first.id, feedbackText: 'blocked' }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBeGreaterThan(0);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it('allows a submission whose most recent row is exactly a window old', async () => {
    const user = await insertTestUser();
    await db.execute(sql`
      INSERT INTO user_feedback (kilo_user_id, feedback_text, created_at)
      VALUES (
        ${user.id},
        'boundary',
        date_trunc('milliseconds', clock_timestamp()) - interval '60000 milliseconds'
      )
    `);

    await expect(
      submitUserFeedback({ userId: user.id, feedbackText: 'fresh submission' })
    ).resolves.toMatchObject({ id: expect.any(String) });

    const rows = await db
      .select()
      .from(user_feedback)
      .where(eq(user_feedback.kilo_user_id, user.id));
    expect(rows).toHaveLength(2);
  });

  it('refuses a submission after a future timestamp and clamps the retry duration', async () => {
    const user = await insertTestUser();
    await db.execute(sql`
      INSERT INTO user_feedback (kilo_user_id, feedback_text, created_at)
      VALUES (${user.id}, 'future', clock_timestamp() + interval '30 seconds')
    `);

    const error = await submitUserFeedback({ userId: user.id, feedbackText: 'blocked' }).then(
      () => null,
      (reason: unknown) => reason
    );
    expect(error).toBeInstanceOf(FeedbackRateLimitError);
    expect((error as FeedbackRateLimitError).retryAfterMs).toBe(60_000);

    const rows = await db
      .select()
      .from(user_feedback)
      .where(eq(user_feedback.kilo_user_id, user.id));
    expect(rows).toHaveLength(1);
  });

  it('does not store or notify when the insert fails', async () => {
    await expect(
      submitUserFeedback({
        userId: `missing-${randomUUID()}`,
        feedbackText: 'cannot be stored',
      })
    ).rejects.toThrow();

    const rows = await db.select().from(user_feedback);
    expect(rows).toHaveLength(0);
    expect(mockTasks).toHaveLength(0);
  });
});
