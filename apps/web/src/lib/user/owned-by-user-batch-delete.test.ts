import type * as WebhookEventObjects from '@/lib/r2/webhook-events';

const mockDeleteWebhookEventObjects = jest.fn(async (_keys: readonly string[]) => {});
jest.mock('@/lib/r2/webhook-events', () => ({
  ...jest.requireActual<typeof WebhookEventObjects>('@/lib/r2/webhook-events'),
  deleteWebhookEventObjects: (keys: readonly string[]) => mockDeleteWebhookEventObjects(keys),
}));

import { eq, sql } from 'drizzle-orm';
import { cloud_agent_code_reviews, webhook_events, webhook_events_v2 } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  deleteAllOwnedByUserIdPages,
  deleteOwnedByUserIdPage,
} from '@/lib/user/owned-by-user-batch-delete';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { webhookEventObjectKey } from '@/lib/r2/webhook-events';

describe('owned-by-user batch delete', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    mockDeleteWebhookEventObjects.mockReset().mockResolvedValue(undefined);
  });

  it('deletes at most one page of webhook events and leaves other users untouched', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-owner-${crypto.randomUUID()}@example.com`,
    });
    const other = await insertTestUser({
      google_user_email: `batch-other-${crypto.randomUUID()}@example.com`,
    });
    await insertWebhookEvents(user.id, 3);
    await insertWebhookEvents(other.id, 1);

    const deleted = await db.transaction(tx =>
      deleteOwnedByUserIdPage(tx, 'webhook_events', user.id, 2)
    );

    expect(deleted).toBe(2);
    expect(await countOwnedWebhookEvents(user.id)).toBe(1);
    expect(await countOwnedWebhookEvents(other.id)).toBe(1);
  });

  it('drains every page of partitioned webhook events and leaves other users untouched', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-v2-owner-${crypto.randomUUID()}@example.com`,
    });
    const other = await insertTestUser({
      google_user_email: `batch-v2-other-${crypto.randomUUID()}@example.com`,
    });
    await insertPartitionedWebhookEvents(user.id, 3);
    await insertPartitionedWebhookEvents(other.id, 1);

    await db.transaction(tx => deleteAllOwnedByUserIdPages(tx, 'webhook_events_v2', user.id, 2));

    expect(await countOwnedPartitionedWebhookEvents(user.id)).toBe(0);
    expect(await countOwnedPartitionedWebhookEvents(other.id)).toBe(1);
  });

  it("deletes the R2 objects of each page's partitioned webhook events", async () => {
    const user = await insertTestUser({
      google_user_email: `batch-r2-owner-${crypto.randomUUID()}@example.com`,
    });
    const other = await insertTestUser({
      google_user_email: `batch-r2-other-${crypto.randomUUID()}@example.com`,
    });
    const owned = await insertPartitionedWebhookEvents(user.id, 3);
    const otherEvents = await insertPartitionedWebhookEvents(other.id, 1);

    await db.transaction(tx => deleteAllOwnedByUserIdPages(tx, 'webhook_events_v2', user.id, 2));

    const calls = mockDeleteWebhookEventObjects.mock.calls.map(([keys]) => keys);
    expect(calls.map(keys => keys.length)).toEqual([2, 1, 0]);
    expect(calls.flat().sort()).toEqual(owned.map(webhookEventObjectKey).sort());
    for (const key of otherEvents.map(webhookEventObjectKey)) {
      expect(calls.flat()).not.toContain(key);
    }
  });

  it('derives the R2 key from the UTC date whatever the session time zone and date style', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-r2-tz-${crypto.randomUUID()}@example.com`,
    });
    // Just after midnight UTC, which is still the previous day in the session time zone below.
    const createdAt = new Date();
    createdAt.setUTCHours(0, 0, 0, 1);
    const [event] = await db
      .insert(webhook_events_v2)
      .values({
        owned_by_user_id: user.id,
        platform: 'github',
        event_type: 'push',
        event_signature: `sig-${crypto.randomUUID()}`,
        created_at: createdAt.toISOString(),
      })
      .returning({ id: webhook_events_v2.id });
    if (!event) throw new Error('expected a stored event');

    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL TimeZone = 'Pacific/Pago_Pago'`);
      await tx.execute(sql`SET LOCAL DateStyle = 'SQL, DMY'`);
      await deleteOwnedByUserIdPage(tx, 'webhook_events_v2', user.id, 2);
    });

    expect(mockDeleteWebhookEventObjects).toHaveBeenCalledWith([
      webhookEventObjectKey({ id: event.id, createdAt: createdAt.toISOString() }),
    ]);
    expect(webhookEventObjectKey({ id: event.id, createdAt: createdAt.toISOString() })).toBe(
      `${createdAt.toISOString().slice(0, 10).replaceAll('-', '/')}/${event.id}.json`
    );
  });

  it('keeps the page of partitioned webhook events when deleting their R2 objects fails', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-r2-fail-${crypto.randomUUID()}@example.com`,
    });
    await insertPartitionedWebhookEvents(user.id, 2);
    mockDeleteWebhookEventObjects.mockRejectedValueOnce(new Error('R2 unavailable'));

    await expect(
      db.transaction(tx => deleteOwnedByUserIdPage(tx, 'webhook_events_v2', user.id, 2))
    ).rejects.toThrow('R2 unavailable');

    expect(await countOwnedPartitionedWebhookEvents(user.id)).toBe(2);
  });

  it('does not touch R2 for the pre-partitioning table', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-r2-legacy-${crypto.randomUUID()}@example.com`,
    });
    await insertWebhookEvents(user.id, 1);

    await db.transaction(tx => deleteAllOwnedByUserIdPages(tx, 'webhook_events', user.id, 2));

    expect(mockDeleteWebhookEventObjects).not.toHaveBeenCalled();
  });

  it('drains every page of code reviews for the target user', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-reviews-${crypto.randomUUID()}@example.com`,
    });
    await insertCodeReviews(user.id, 3);

    await db.transaction(tx =>
      deleteAllOwnedByUserIdPages(tx, 'cloud_agent_code_reviews', user.id, 2)
    );

    expect(await countOwnedCodeReviews(user.id)).toBe(0);
  });
});

async function insertWebhookEvents(userId: string, count: number): Promise<void> {
  await db.insert(webhook_events).values(
    Array.from({ length: count }, (_, index) => ({
      owned_by_user_id: userId,
      platform: 'github',
      event_type: 'push',
      event_action: 'created',
      payload: { index },
      headers: {},
      event_signature: `sig-${userId}-${index}-${crypto.randomUUID()}`,
    }))
  );
}

async function insertPartitionedWebhookEvents(userId: string, count: number) {
  return db
    .insert(webhook_events_v2)
    .values(
      Array.from({ length: count }, (_, index) => ({
        owned_by_user_id: userId,
        platform: 'github',
        event_type: 'push',
        event_action: 'created',
        event_signature: `sig-${userId}-${index}-${crypto.randomUUID()}`,
      }))
    )
    .returning({ id: webhook_events_v2.id, createdAt: webhook_events_v2.created_at });
}

async function countOwnedPartitionedWebhookEvents(userId: string): Promise<number> {
  const rows = await db
    .select({ id: webhook_events_v2.id })
    .from(webhook_events_v2)
    .where(eq(webhook_events_v2.owned_by_user_id, userId));
  return rows.length;
}

async function insertCodeReviews(userId: string, count: number): Promise<void> {
  await db.insert(cloud_agent_code_reviews).values(
    Array.from({ length: count }, (_, index) => {
      const id = crypto.randomUUID();
      return {
        id,
        owned_by_user_id: userId,
        repo_full_name: `batch-test/repo-${id}`,
        pr_number: index + 1,
        pr_url: `https://example.com/batch-test/repo-${id}/pull/${index + 1}`,
        pr_title: 'Test PR',
        pr_author: 'author',
        base_ref: 'main',
        head_ref: `feature-${id}`,
        head_sha: id.replaceAll('-', ''),
        platform: 'github' as const,
        status: 'completed',
      };
    })
  );
}

async function countOwnedWebhookEvents(userId: string): Promise<number> {
  const rows = await db
    .select({ id: webhook_events.id })
    .from(webhook_events)
    .where(eq(webhook_events.owned_by_user_id, userId));
  return rows.length;
}

async function countOwnedCodeReviews(userId: string): Promise<number> {
  const rows = await db
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.owned_by_user_id, userId));
  return rows.length;
}
