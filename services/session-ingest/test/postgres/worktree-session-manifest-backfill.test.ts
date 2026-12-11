import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import { backfillWorktreeSessionManifest } from '@kilocode/db/worktree-session-manifest-backfill';

const worktreeId = 'worktree_11111111-1111-4111-8111-111111111111';
const otherWorktreeId = 'worktree_22222222-2222-4222-8222-222222222222';
const userId = 'oauth/manifest-backfill-owner';
const firstChat = 'ses_11111111111111111111111111';
const secondChat = 'ses_22222222222222222222222222';
const firstCloud = 'agent_legacy_session';
const secondCloud = 'workspace_22222222-2222-4222-8222-222222222222';
let client: ReturnType<typeof createDrizzleClient>;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The manifest backfill tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  await client.db.execute(sql`
    CREATE TEMP TABLE cloud_agent_worktrees (
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TEMP TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      cloud_agent_worktree_id text,
      parent_session_id text,
      cloud_agent_session_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (session_id, kilo_user_id)
    );
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(sql`
    TRUNCATE pg_temp.cloud_agent_worktrees, pg_temp.cli_sessions_v2
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cloud_agent_worktrees (worktree_id, kilo_user_id)
    VALUES (${worktreeId}, ${userId})
  `);
  await client.db.execute(sql`
    INSERT INTO pg_temp.cli_sessions_v2 (
      session_id, kilo_user_id, cloud_agent_worktree_id, parent_session_id,
      cloud_agent_session_id, created_at
    ) VALUES
      (${firstChat}, ${userId}, ${worktreeId}, NULL, ${firstCloud}, '2026-01-01T00:00:00Z'),
      (${secondChat}, ${userId}, ${worktreeId}, NULL, ${secondCloud}, '2026-01-02T00:00:00Z')
  `);
});

async function storedManifest() {
  const [row] = (
    await client.db.execute<{ session_manifest: unknown }>(sql`
      SELECT session_manifest FROM pg_temp.cloud_agent_worktrees WHERE worktree_id = ${worktreeId}
    `)
  ).rows;
  return row?.session_manifest;
}

describe('backfillWorktreeSessionManifest', () => {
  it('keeps a legacy ID and never resurrects a deleted chat', async () => {
    // Simulate the batch read that happened before the per-worktree transaction: a chat is
    // deleted between that read and the write.
    await client.db.execute(sql`
      DELETE FROM pg_temp.cli_sessions_v2
      WHERE session_id = ${secondChat} AND kilo_user_id = ${userId}
    `);
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'updated', entriesAdded: 1 });
    expect(await storedManifest()).toEqual([
      {
        sessionId: firstChat,
        cloudAgentSessionId: firstCloud,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ]);
    // A second run converges without another write.
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'unchanged' });
  });

  it('skips a workspace whose deletion started or completed', async () => {
    for (const column of ['deletion_started_at', 'deletion_completed_at'] as const) {
      await client.db.execute(sql`
        UPDATE pg_temp.cloud_agent_worktrees
        SET deletion_started_at = NULL, deletion_completed_at = NULL, session_manifest = '[]'::jsonb
        WHERE worktree_id = ${worktreeId}
      `);
      await client.db.execute(sql`
        UPDATE pg_temp.cloud_agent_worktrees
        SET ${sql.identifier(column)} = now()
        WHERE worktree_id = ${worktreeId}
      `);
      await expect(
        backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: false })
      ).resolves.toEqual({ status: 'skipped', reason: 'deleting' });
      await expect(
        backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: true })
      ).resolves.toEqual({ status: 'skipped', reason: 'deleting' });
      expect(await storedManifest()).toEqual([]);
    }
  });

  it('reports a missing workspace and an unreadable manifest', async () => {
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId: otherWorktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'skipped', reason: 'missing' });
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET session_manifest = '{"not":"an array"}'::jsonb
      WHERE worktree_id = ${worktreeId}
    `);
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'invalid' });
  });

  it('does not report a complete backfill for a root with an empty Cloud Agent ID', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cli_sessions_v2 SET cloud_agent_session_id = '' WHERE session_id = ${firstChat}
    `);
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: false })
    ).resolves.toEqual({ status: 'invalid' });
    expect(await storedManifest()).toEqual([]);
  });

  it('counts a dry-run plan without writing it', async () => {
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: true })
    ).resolves.toEqual({ status: 'updated', entriesAdded: 2 });
    expect(await storedManifest()).toEqual([]);
  });

  it('reports a same-length content correction as an update in a dry run', async () => {
    await client.db.execute(sql`
      UPDATE pg_temp.cloud_agent_worktrees
      SET session_manifest = ${JSON.stringify([
        {
          sessionId: firstChat,
          cloudAgentSessionId: secondCloud,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          sessionId: secondChat,
          cloudAgentSessionId: secondCloud,
          createdAt: '2026-01-02T00:00:00.000Z',
        },
      ])}::jsonb
      WHERE worktree_id = ${worktreeId}
    `);
    await expect(
      backfillWorktreeSessionManifest(client.db, { worktreeId, dryRun: true })
    ).resolves.toEqual({ status: 'updated', entriesAdded: 0 });
    expect(await storedManifest()).toHaveLength(2);
  });
});
