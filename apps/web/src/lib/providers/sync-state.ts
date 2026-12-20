import 'server-only';

import { ai_gateway_sync_providers_state } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sql } from 'drizzle-orm';

// The sync crons run every 5 minutes, so an hour without a completed run means a dozen missed runs.
export const SYNC_JOB_STALE_AFTER_MS = 60 * 60 * 1000;

const LAST_COMPLETED_COLUMNS = {
  providers: 'last_completed_at',
  direct_byok: 'direct_byok_last_completed_at',
} as const satisfies Record<string, keyof typeof ai_gateway_sync_providers_state.$inferSelect>;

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

async function writeLatestTimestamp(
  column: (typeof LAST_COMPLETED_COLUMNS)[SyncJobId],
  iso: string
) {
  await db
    .insert(ai_gateway_sync_providers_state)
    .values(
      column === 'last_completed_at'
        ? { id: 1, last_completed_at: iso }
        : { id: 1, direct_byok_last_completed_at: iso }
    )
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
