import { eq, sql } from 'drizzle-orm';
import {
  cloud_agent_code_reviews,
  code_indexing_manifest,
  code_indexing_search,
  kilocode_users,
  security_findings,
  source_embeddings,
  user_notification_history,
  webhook_events_v2,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  clearBlockedByUserIdPage,
  deleteAllOwnedByUserIdPages,
  deleteOwnedByUserIdPage,
  OWNED_BY_USER_DELETE_TABLES,
  type OwnedByUserDeleteTable,
} from '@/lib/user/owned-by-user-batch-delete';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

describe('owned-by-user batch delete', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('deletes at most one page of webhook events and leaves other users untouched', async () => {
    const user = await insertTestUser({
      google_user_email: `batch-owner-${crypto.randomUUID()}@example.com`,
    });
    const other = await insertTestUser({
      google_user_email: `batch-other-${crypto.randomUUID()}@example.com`,
    });
    await insertPartitionedWebhookEvents(user.id, 3);
    await insertPartitionedWebhookEvents(other.id, 1);

    const deleted = await db.transaction(tx =>
      deleteOwnedByUserIdPage(tx, 'webhook_events_v2', user.id, 2)
    );

    expect(deleted).toBe(2);
    expect(await countOwnedPartitionedWebhookEvents(user.id)).toBe(1);
    expect(await countOwnedPartitionedWebhookEvents(other.id)).toBe(1);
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

  it.each(OWNED_BY_USER_DELETE_TABLES)(
    'drains bulky table %s in bounded pages and leaves other users untouched',
    async table => {
      const user = await insertTestUser({
        google_user_email: `bulky-owner-${table}-${crypto.randomUUID()}@example.com`,
      });
      const other = await insertTestUser({
        google_user_email: `bulky-other-${table}-${crypto.randomUUID()}@example.com`,
      });
      await seedBulkyRows(table, user.id, 3);
      await seedBulkyRows(table, other.id, 1);

      await db.transaction(tx => deleteAllOwnedByUserIdPages(tx, table, user.id, 2));

      expect(await countBulkyRows(table, user.id)).toBe(0);
      expect(await countBulkyRows(table, other.id)).toBe(1);
    }
  );

  it('clears a bounded page of blocked_by links ordered by id', async () => {
    const erasing = await insertTestUser({
      google_user_email: `blocked-erasing-${crypto.randomUUID()}@example.com`,
    });
    const blockedA = await insertTestUser({
      google_user_email: `blocked-a-${crypto.randomUUID()}@example.com`,
    });
    const blockedB = await insertTestUser({
      google_user_email: `blocked-b-${crypto.randomUUID()}@example.com`,
    });
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: erasing.id })
      .where(eq(kilocode_users.id, blockedA.id));
    await db
      .update(kilocode_users)
      .set({ blocked_by_kilo_user_id: erasing.id })
      .where(eq(kilocode_users.id, blockedB.id));

    const cleared = await db.transaction(tx => clearBlockedByUserIdPage(tx, erasing.id, 1));

    expect(cleared).toBe(1);
    expect(await countRowsBlockedBy(erasing.id)).toBe(1);
    expect(await db.transaction(tx => clearBlockedByUserIdPage(tx, erasing.id, 1))).toBe(1);
    expect(await countRowsBlockedBy(erasing.id)).toBe(0);
  });
});

async function seedBulkyRows(table: OwnedByUserDeleteTable, userId: string, count: number) {
  for (let index = 0; index < count; index += 1) {
    const marker = `${userId}-${index}-${crypto.randomUUID()}`;
    switch (table) {
      case 'webhook_events_v2':
        await insertPartitionedWebhookEvents(userId, 1);
        break;
      case 'cloud_agent_code_reviews':
        await insertCodeReviews(userId, 1);
        break;
      case 'source_embeddings': {
        const org = await createOrganization(`bulky-embeddings-${marker}`);
        const embedding = `[${Array.from({ length: 1536 }, () => '0').join(',')}]`;
        await db.execute(sql`
          INSERT INTO source_embeddings
            (organization_id, kilo_user_id, project_id, embedding, file_path, start_line, end_line)
          VALUES
            (${org.id}, ${userId}, 'project', ${embedding}::vector, ${marker}, 1, 2)
        `);
        break;
      }
      case 'code_indexing_search':
        await db.insert(code_indexing_search).values({
          organization_id: crypto.randomUUID(),
          kilo_user_id: userId,
          query: marker,
          project_id: 'project',
          metadata: {},
        });
        break;
      case 'code_indexing_manifest':
        await db.insert(code_indexing_manifest).values({
          organization_id: crypto.randomUUID(),
          kilo_user_id: userId,
          project_id: 'project',
          git_branch: 'main',
          file_hash: marker,
          file_path: marker,
          chunk_count: 1,
        });
        break;
      case 'user_notification_history':
        await db.insert(user_notification_history).values({
          user_id: userId,
          category: 'chatMessages',
          push_type: 'chat.message',
          payload: { marker },
          fallback_title: 'Kilo',
          fallback_body: 'Body',
          idempotency_key: marker,
          dedupe_bucket: 1,
        });
        break;
      case 'security_findings':
        await db.insert(security_findings).values({
          owned_by_user_id: userId,
          repo_full_name: 'batch-test/repo',
          source: 'dependabot',
          source_id: marker,
          severity: 'high',
          package_name: 'lodash',
          package_ecosystem: 'npm',
          title: 'Finding',
        });
        break;
      default:
        throw new Error(`Unknown owned-by-user table: ${String(table)}`);
    }
  }
}

async function countBulkyRows(table: OwnedByUserDeleteTable, userId: string): Promise<number> {
  switch (table) {
    case 'webhook_events_v2':
      return countOwnedPartitionedWebhookEvents(userId);
    case 'cloud_agent_code_reviews':
      return countOwnedCodeReviews(userId);
    case 'source_embeddings': {
      const rows = await db
        .select({ id: source_embeddings.id })
        .from(source_embeddings)
        .where(eq(source_embeddings.kilo_user_id, userId));
      return rows.length;
    }
    case 'code_indexing_search': {
      const rows = await db
        .select({ id: code_indexing_search.id })
        .from(code_indexing_search)
        .where(eq(code_indexing_search.kilo_user_id, userId));
      return rows.length;
    }
    case 'code_indexing_manifest': {
      const rows = await db
        .select({ id: code_indexing_manifest.id })
        .from(code_indexing_manifest)
        .where(eq(code_indexing_manifest.kilo_user_id, userId));
      return rows.length;
    }
    case 'user_notification_history': {
      const rows = await db
        .select({ id: user_notification_history.id })
        .from(user_notification_history)
        .where(eq(user_notification_history.user_id, userId));
      return rows.length;
    }
    case 'security_findings': {
      const rows = await db
        .select({ id: security_findings.id })
        .from(security_findings)
        .where(eq(security_findings.owned_by_user_id, userId));
      return rows.length;
    }
    default:
      throw new Error(`Unknown owned-by-user table: ${String(table)}`);
  }
}

async function countRowsBlockedBy(userId: string): Promise<number> {
  const rows = await db
    .select({ id: kilocode_users.id })
    .from(kilocode_users)
    .where(eq(kilocode_users.blocked_by_kilo_user_id, userId));
  return rows.length;
}

async function insertPartitionedWebhookEvents(userId: string, count: number): Promise<void> {
  await db.insert(webhook_events_v2).values(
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

async function countOwnedCodeReviews(userId: string): Promise<number> {
  const rows = await db
    .select({ id: cloud_agent_code_reviews.id })
    .from(cloud_agent_code_reviews)
    .where(eq(cloud_agent_code_reviews.owned_by_user_id, userId));
  return rows.length;
}
