import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import { cloud_agent_worktrees } from '@kilocode/db/schema';
import { eq, sql } from 'drizzle-orm';
import { persistWorkspaceActivityForWorktree } from '../../src/services/workspace-activity';

const userId = 'oauth/workspace-activity-test';
const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
let client: DrizzleClient;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
  )
    throw new Error('Workspace activity tests require local PostgreSQL');
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  await client.db.execute(
    sql`CREATE TEMP TABLE cloud_agent_worktrees (LIKE public.cloud_agent_worktrees INCLUDING DEFAULTS)`
  );
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`TRUNCATE pg_temp.cloud_agent_worktrees`);
  await client.db
    .insert(cloud_agent_worktrees)
    .values({ worktree_id: worktreeId, kilo_user_id: userId });
});

async function activity() {
  const [row] = await client.db
    .select({
      at: cloud_agent_worktrees.last_activity_at,
      updated: cloud_agent_worktrees.updated_at,
    })
    .from(cloud_agent_worktrees)
    .where(eq(cloud_agent_worktrees.worktree_id, worktreeId));
  return row;
}

it('updates workspace activity directly by worktree id while honoring organization and deletion guards', async () => {
  await persistWorkspaceActivityForWorktree(
    client.db,
    userId,
    { worktreeId, organizationId: '22222222-2222-4222-8222-222222222222' },
    '2026-11-16T11:00:00Z'
  );
  expect((await activity())?.at).toBeNull();
  await persistWorkspaceActivityForWorktree(
    client.db,
    userId,
    { worktreeId, organizationId: null },
    '2026-11-16T11:00:00Z'
  );
  expect(new Date((await activity())?.at ?? '').toISOString()).toBe('2026-11-16T11:00:00.000Z');
  await client.db
    .update(cloud_agent_worktrees)
    .set({ deletion_started_at: '2026-11-16T10:00:00Z' });
  await persistWorkspaceActivityForWorktree(
    client.db,
    userId,
    { worktreeId, organizationId: null },
    '2026-11-16T12:00:00Z'
  );
  expect(new Date((await activity())?.at ?? '').toISOString()).toBe('2026-11-16T11:00:00.000Z');
});
