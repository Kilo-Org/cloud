import type { Client as PgClient } from 'pg';
import { Client } from '@kilocode/web-shared/lib/drizzle';
import { computeDatabaseUrl } from '@kilocode/db';

/**
 * Test-only seam for the `agent_configs` row lock.
 *
 * A settings mutation reads the config, then writes it in its own transaction. The row lock is a
 * real Postgres lock, so a test can hold it on a second connection and observe the settings write
 * queue behind it: the settings call read the previously committed row, and its conflict update
 * sees the row the holder committed. This is what makes a concurrent-writer regression observable
 * without fake timing.
 */

/**
 * Counts backends waiting on a lock for a statement that touches `agent_configs`.
 * The observation runs on its own connection, and `pg_backend_pid()` keeps the
 * counter from matching the observation statement itself.
 */
export const AGENT_CONFIG_LOCK_WAITERS = `
  SELECT count(*)::int AS blocked
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND pid <> pg_backend_pid()
    AND state = 'active'
    AND wait_event_type = 'Lock'
    AND query ILIKE '%agent_configs%'
`;

/**
 * Poll pacing for the lock wait below. The awaited condition is the Postgres lock,
 * which no fake timer can drive; 50 ms only bounds how often the monitor looks.
 */
async function pollDelay(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 50);
  return promise;
}

/**
 * Waits until a settings write is queued behind the held row lock. The wait is a
 * Postgres lock, not a timer, so it is polled on a connection of its own.
 */
export async function waitForAgentConfigLockWaiters(monitor: PgClient): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await monitor.query<{ blocked: number }>(AGENT_CONFIG_LOCK_WAITERS);
    if ((rows[0]?.blocked ?? 0) > 0) {
      return;
    }
    await pollDelay();
  }
  throw new Error('expected the settings write to wait on the held agent_configs row lock');
}

/**
 * Runs `settingsCall` while a second connection holds the owner's `agent_configs`
 * row lock and merges `concurrentConfigPatch` into the stored `config`.
 *
 * The settings call reads the previously committed row, then waits on its upsert
 * until this concurrent write commits, so the call's conflict update sees the
 * concurrent patch. Returns the settings call's result.
 */
export async function runWithConcurrentAgentConfigWrite<T>(params: {
  owner: { type: 'user' | 'org'; id: string };
  platform: string;
  agentType?: string;
  concurrentConfigPatch: Record<string, unknown>;
  settingsCall: () => Promise<T>;
}): Promise<T> {
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  const monitor = new Client({ connectionString: computeDatabaseUrl() });
  let pending: Promise<T> | undefined;
  try {
    await blocker.connect();
    await monitor.connect();
    await blocker.query('BEGIN');
    const ownerColumn =
      params.owner.type === 'org' ? 'owned_by_organization_id' : 'owned_by_user_id';
    await blocker.query(
      `UPDATE agent_configs
          SET config = config || $1::jsonb,
              is_enabled = is_enabled
        WHERE ${ownerColumn} = $2
          AND agent_type = $3
          AND platform = $4`,
      [
        JSON.stringify(params.concurrentConfigPatch),
        params.owner.id,
        params.agentType ?? 'code_review',
        params.platform,
      ]
    );

    pending = params.settingsCall();
    await waitForAgentConfigLockWaiters(monitor);
    await blocker.query('COMMIT');
    return await pending;
  } finally {
    await blocker.end().catch(() => undefined);
    await monitor.end().catch(() => undefined);
    if (pending) {
      await pending.catch(() => undefined);
    }
  }
}
