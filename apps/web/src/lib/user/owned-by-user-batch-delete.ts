import { sql } from 'drizzle-orm';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

export const OWNED_BY_USER_DELETE_PAGE_SIZE = 200;

export const OWNED_BY_USER_DELETE_TABLES = [
  'webhook_events_v2',
  'cloud_agent_code_reviews',
  'source_embeddings',
  'code_indexing_search',
  'code_indexing_manifest',
  'user_notification_history',
  'security_findings',
] as const;

export type OwnedByUserDeleteTable = (typeof OWNED_BY_USER_DELETE_TABLES)[number];

function tableConfig(table: OwnedByUserDeleteTable): { table: string; ownerColumn: string } {
  switch (table) {
    case 'webhook_events_v2':
      return { table: 'webhook_events_v2', ownerColumn: 'owned_by_user_id' };
    case 'cloud_agent_code_reviews':
      return { table: 'cloud_agent_code_reviews', ownerColumn: 'owned_by_user_id' };
    case 'source_embeddings':
      return { table: 'source_embeddings', ownerColumn: 'kilo_user_id' };
    case 'code_indexing_search':
      return { table: 'code_indexing_search', ownerColumn: 'kilo_user_id' };
    case 'code_indexing_manifest':
      return { table: 'code_indexing_manifest', ownerColumn: 'kilo_user_id' };
    case 'user_notification_history':
      return { table: 'user_notification_history', ownerColumn: 'user_id' };
    case 'security_findings':
      return { table: 'security_findings', ownerColumn: 'owned_by_user_id' };
    default:
      throw new Error(`Unknown owned-by-user table: ${String(table)}`);
  }
}

export async function deleteOwnedByUserIdPage(
  tx: DrizzleTransaction,
  table: OwnedByUserDeleteTable,
  userId: string,
  limit: number
): Promise<number> {
  const config = tableConfig(table);
  const relation = sql.raw(config.table);
  const owner = sql.raw(config.ownerColumn);
  const result = await tx.execute<{ id: string }>(sql`
    DELETE FROM ${relation}
    WHERE id IN (
      SELECT id FROM ${relation}
      WHERE ${owner} = ${userId}
      LIMIT ${sql.raw(String(limit))}
    )
    RETURNING id
  `);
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

/**
 * Clears one bounded page of other users' `blocked_by` links to the erased user.
 * Ordered by id so repeated pages always advance.
 */
export async function clearBlockedByUserIdPage(
  tx: DrizzleTransaction,
  userId: string,
  limit: number
): Promise<number> {
  const result = await tx.execute<{ id: string }>(sql`
    UPDATE kilocode_users
    SET blocked_by_kilo_user_id = NULL
    WHERE id IN (
      SELECT id FROM kilocode_users
      WHERE blocked_by_kilo_user_id = ${userId}
      ORDER BY id
      LIMIT ${sql.raw(String(limit))}
    )
    RETURNING id
  `);
  return result.rows.length;
}
