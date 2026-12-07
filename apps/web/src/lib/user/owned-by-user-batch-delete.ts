import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { deleteWebhookEventObjects, webhookEventObjectKey } from '@/lib/r2/webhook-events';

export const OWNED_BY_USER_DELETE_PAGE_SIZE = 200;

export const OWNED_BY_USER_DELETE_TABLES = [
  'webhook_events',
  'webhook_events_v2',
  'cloud_agent_code_reviews',
] as const;

export type OwnedByUserDeleteTable = (typeof OWNED_BY_USER_DELETE_TABLES)[number];

function tableSql(table: OwnedByUserDeleteTable) {
  switch (table) {
    case 'webhook_events':
      return sql.raw('webhook_events');
    case 'webhook_events_v2':
      return sql.raw('webhook_events_v2');
    case 'cloud_agent_code_reviews':
      return sql.raw('cloud_agent_code_reviews');
  }
}

export async function deleteOwnedByUserIdPage(
  tx: DrizzleTransaction,
  table: OwnedByUserDeleteTable,
  userId: string,
  limit: number
): Promise<number> {
  const result = await tx.execute<{ id: string; created_at: string }>(sql`
    DELETE FROM ${tableSql(table)}
    WHERE id IN (
      SELECT id FROM ${tableSql(table)}
      WHERE owned_by_user_id = ${userId}
      LIMIT ${sql.raw(String(limit))}
    )
    RETURNING id, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at
  `);
  if (table === 'webhook_events_v2') {
    // After the delete, so an upload still in flight waits for this
    // transaction, finds its row gone and deletes its own object (see
    // logWebhookEvent). A failure here rolls the page back.
    await deleteWebhookEventObjects(
      result.rows.map(row => webhookEventObjectKey({ id: row.id, createdAt: row.created_at }))
    );
  }
  return result.rows.length;
}

export async function deleteAllOwnedByUserIdPages(
  tx: DrizzleTransaction,
  table: OwnedByUserDeleteTable,
  userId: string,
  limit: number
): Promise<void> {
  while ((await deleteOwnedByUserIdPage(tx, table, userId, limit)) > 0) {
    // Drain remaining rows one page at a time so each statement stays bounded.
  }
}
