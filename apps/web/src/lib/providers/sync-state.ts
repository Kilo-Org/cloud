import 'server-only';

import { ai_gateway_sync_providers_state } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';

// The sync crons run every 5 minutes, so an hour without a completed run means a dozen missed runs.
export const SYNC_JOB_STALE_AFTER_MS = 60 * 60 * 1000;

const LAST_COMPLETED_INSERT_VALUES = {
  last_completed_at: (iso: string) => ({ id: 1, last_completed_at: iso }),
  direct_byok_last_completed_at: (iso: string) => ({ id: 1, direct_byok_last_completed_at: iso }),
} as const;

type LastCompletedColumn = keyof typeof LAST_COMPLETED_INSERT_VALUES;

const LAST_COMPLETED_COLUMNS = {
  providers: 'last_completed_at',
  direct_byok: 'direct_byok_last_completed_at',
} as const satisfies Record<string, LastCompletedColumn>;

export type SyncJobId = keyof typeof LAST_COMPLETED_COLUMNS;

export function parseIsoTimestamp(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function isSyncStale(lastCompletedAt: Date | null, now: Date): boolean {
  return (
    lastCompletedAt !== null && now.getTime() - lastCompletedAt.getTime() >= SYNC_JOB_STALE_AFTER_MS
  );
}

async function writeLatestTimestamp(column: LastCompletedColumn, iso: string) {
  await db
    .insert(ai_gateway_sync_providers_state)
    .values(LAST_COMPLETED_INSERT_VALUES[column](iso))
    .onConflictDoUpdate({
      target: ai_gateway_sync_providers_state.id,
      set: {
        [column]: sql`GREATEST(${ai_gateway_sync_providers_state[column]}, excluded.${sql.identifier(column)})`,
      },
    });
}

export async function recordSyncCompleted(jobId: SyncJobId): Promise<string> {
  const completedAt = new Date().toISOString();
  await writeLatestTimestamp(LAST_COMPLETED_COLUMNS[jobId], completedAt);
  return completedAt;
}
