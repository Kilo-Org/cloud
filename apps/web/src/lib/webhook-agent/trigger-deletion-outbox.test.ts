import { randomUUID } from 'node:crypto';
import { and, eq, inArray, like } from 'drizzle-orm';
import { webhook_trigger_deletion_outbox } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  deleteWorkerTrigger,
  isWebhookAgentConfigured,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  claimDueTriggerDeletions,
  dispatchWebhookTriggerDeletions,
  markTriggerDeletionRetry,
  reclaimStaleTriggerDeletions,
  TRIGGER_DELETION_OUTBOX_INITIAL_RETRY_BACKOFF_MS,
  TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS,
  TRIGGER_DELETION_OUTBOX_STALE_SENDING_WINDOW_MS,
} from './trigger-deletion-outbox';

jest.mock('@/lib/webhook-agent/webhook-agent-client', () => ({
  deleteWorkerTrigger: jest.fn(async () => ({ success: true })),
  isWebhookAgentConfigured: jest.fn(() => true),
}));

const testPrefix = `trigger-deletion-outbox-test-${randomUUID()}-`;

async function insertRow(
  overrides: Partial<typeof webhook_trigger_deletion_outbox.$inferInsert> = {}
) {
  const [row] = await db
    .insert(webhook_trigger_deletion_outbox)
    .values({
      user_id: 'outbox-test-user',
      trigger_id: `${testPrefix}${randomUUID()}`,
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('Failed to insert outbox row');
  return row;
}

afterEach(async () => {
  jest.mocked(deleteWorkerTrigger).mockReset();
  jest.mocked(deleteWorkerTrigger).mockResolvedValue({ success: true });
  jest.mocked(isWebhookAgentConfigured).mockReset();
  jest.mocked(isWebhookAgentConfigured).mockReturnValue(true);
  await db
    .delete(webhook_trigger_deletion_outbox)
    .where(like(webhook_trigger_deletion_outbox.trigger_id, `${testPrefix}%`));
});

it('reclaims stale sending rows and leaves fresh claims alone', async () => {
  const stale = await insertRow({
    status: 'sending',
    claimed_at: new Date(
      Date.now() - TRIGGER_DELETION_OUTBOX_STALE_SENDING_WINDOW_MS - 1000
    ).toISOString(),
  });
  const fresh = await insertRow({
    status: 'sending',
    claimed_at: new Date().toISOString(),
  });

  const reclaimed = await reclaimStaleTriggerDeletions();
  expect(reclaimed.filter(row => row.trigger_id.startsWith(testPrefix)).map(row => row.id)).toEqual(
    [stale.id]
  );

  const rows = await db
    .select({
      id: webhook_trigger_deletion_outbox.id,
      status: webhook_trigger_deletion_outbox.status,
      claimedAt: webhook_trigger_deletion_outbox.claimed_at,
    })
    .from(webhook_trigger_deletion_outbox)
    .where(inArray(webhook_trigger_deletion_outbox.id, [stale.id, fresh.id]));
  expect(rows).toEqual(
    expect.arrayContaining([
      { id: stale.id, status: 'pending', claimedAt: null },
      { id: fresh.id, status: 'sending', claimedAt: fresh.claimed_at },
    ])
  );
});

it('only claims scheduled rows when includeScheduled is true', async () => {
  const due = await insertRow({
    status: 'pending',
    next_attempt_at: new Date(Date.now() - 1000).toISOString(),
  });
  const scheduled = await insertRow({
    status: 'pending',
    next_attempt_at: new Date(Date.now() + 60_000).toISOString(),
  });

  const claimedDue = await claimDueTriggerDeletions({
    limit: 10,
    ids: [due.id, scheduled.id],
    includeScheduled: false,
  });
  expect(claimedDue.map(row => row.id)).toEqual([due.id]);

  const [stillPending] = await db
    .select({ status: webhook_trigger_deletion_outbox.status })
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.id, scheduled.id));
  expect(stillPending?.status).toBe('pending');

  const claimedScheduled = await claimDueTriggerDeletions({
    limit: 10,
    ids: [scheduled.id],
    includeScheduled: true,
  });
  expect(claimedScheduled.map(row => row.id)).toEqual([scheduled.id]);
});

it('schedules a retry with backoff before the attempt limit', async () => {
  const row = await insertRow({
    status: 'sending',
    claimed_at: new Date().toISOString(),
    attempts: 0,
  });
  const claimedAt = row.claimed_at;
  if (!claimedAt) throw new Error('Expected a claim timestamp');

  const result = await markTriggerDeletionRetry({
    id: row.id,
    claimedAt,
    error: 'temporary failure',
  });
  expect(result?.outcome).toBe('retried');

  const [updated] = await db
    .select()
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.id, row.id));
  expect(updated).toMatchObject({
    status: 'pending',
    attempts: 1,
    claimed_at: null,
    last_error: 'temporary failure',
  });
  expect(updated?.next_attempt_at).not.toBeNull();
  expect(new Date(updated?.next_attempt_at ?? '').getTime()).toBeGreaterThan(
    Date.now() + TRIGGER_DELETION_OUTBOX_INITIAL_RETRY_BACKOFF_MS / 2
  );
});

it('moves a row to failed after the maximum number of attempts', async () => {
  const row = await insertRow({
    status: 'sending',
    claimed_at: new Date().toISOString(),
    attempts: TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS - 1,
  });
  const claimedAt = row.claimed_at;
  if (!claimedAt) throw new Error('Expected a claim timestamp');

  const result = await markTriggerDeletionRetry({
    id: row.id,
    claimedAt,
    error: 'still unavailable',
  });
  expect(result?.outcome).toBe('failed');

  const [updated] = await db
    .select()
    .from(webhook_trigger_deletion_outbox)
    .where(eq(webhook_trigger_deletion_outbox.id, row.id));
  expect(updated).toMatchObject({
    status: 'failed',
    attempts: TRIGGER_DELETION_OUTBOX_MAX_ATTEMPTS,
    claimed_at: null,
    next_attempt_at: null,
    last_error: 'still unavailable',
  });
});

it('stops claiming once the dispatch budget is spent', async () => {
  const rows = await Promise.all([
    insertRow({ status: 'pending' }),
    insertRow({ status: 'pending' }),
    insertRow({ status: 'pending' }),
  ]);
  const ids = rows.map(row => row.id);
  jest.mocked(deleteWorkerTrigger).mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 300));
    return { success: true };
  });

  const summary = await dispatchWebhookTriggerDeletions({
    ids,
    limit: rows.length,
    concurrency: 1,
    budgetMs: 100,
  });

  expect(summary).toMatchObject({ claimed: 1, delivered: 1, retried: 0, failed: 0 });
  expect(jest.mocked(deleteWorkerTrigger)).toHaveBeenCalledTimes(1);
  const remaining = await db
    .select({ id: webhook_trigger_deletion_outbox.id })
    .from(webhook_trigger_deletion_outbox)
    .where(
      and(
        inArray(webhook_trigger_deletion_outbox.id, ids),
        eq(webhook_trigger_deletion_outbox.status, 'pending')
      )
    );
  expect(remaining).toHaveLength(2);
});
