import { sql } from 'drizzle-orm';
import { advisoryLockSql, advisoryTryLockSql } from '../db/advisory-locks';
import type { UtsDb } from '../db/client';

/**
 * De-duplicated sidebar grant ids in the order every bulk caller acquires their per-grant
 * advisory locks. `sidebarGrant` takes the subject lock before its one grant lock, and the
 * tombstone/issue triggers take a single grant lock; bulk callers must lock grants before
 * locking their rows so they cannot invert that order.
 */
function orderedGrantIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort();
}

/** Acquire every sidebar grant's exclusive advisory lock before locking its row. */
export async function lockWorkspaceSidebarGrants(tx: UtsDb, ids: readonly string[]): Promise<void> {
  const ordered = orderedGrantIds(ids);
  if (ordered.length === 0) return;
  await tx.execute(sql`
    SELECT ${advisoryLockSql('workspaceSidebarGrant', sql`grants.id::text`, 'exclusive')}
    FROM unnest(${sql.param(ordered)}::uuid[]) AS grants(id)
    ORDER BY grants.id
  `);
}

/** Acquire the sidebar grant advisory locks that are free, returning their ids in id order. */
export async function tryLockWorkspaceSidebarGrants(
  tx: UtsDb,
  ids: readonly string[]
): Promise<string[]> {
  const ordered = orderedGrantIds(ids);
  if (ordered.length === 0) return [];
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT grants.id
    FROM unnest(${sql.param(ordered)}::uuid[]) AS grants(id)
    WHERE ${advisoryTryLockSql('workspaceSidebarGrant', sql`grants.id::text`)}
    ORDER BY grants.id
  `);
  return rows.map(row => row.id);
}
