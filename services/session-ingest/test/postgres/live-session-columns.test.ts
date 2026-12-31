import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDrizzleClient, getWorkerDb, type DrizzleClient } from '@kilocode/db/client';
import type * as DbClient from '@kilocode/db/client';
import {
  agent_briefing_context_preferences,
  cli_sessions_v2,
  cloud_agent_worktrees,
} from '@kilocode/db/schema';
import type { SessionLiveSummary } from '@kilocode/session-ingest-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { persistLiveSessionColumns } from '../../src/dos/SessionIngestDO';

vi.mock('cloudflare:workers', () => ({ DurableObject: class DurableObject {} }));
vi.mock('@kilocode/db/client', async importOriginal => ({
  ...(await importOriginal<typeof DbClient>()),
  getWorkerDb: vi.fn(),
}));
vi.mock('../../src/remote-session-notifications', () => ({ refreshGlanceableSessions: vi.fn() }));

const userId = 'oauth/live-session-columns-test';
const sessionId = 'ses_12345678901234567890123456';
let client: DrizzleClient;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('Live session column tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  // Session-local copies of the tables test the real queries without changing shared data.
  await client.db.execute(sql`
    CREATE TEMP TABLE cli_sessions_v2 (LIKE public.cli_sessions_v2 INCLUDING DEFAULTS)
  `);
  await client.db.execute(sql`
    CREATE TEMP TABLE agent_briefing_context_preferences (
      LIKE public.agent_briefing_context_preferences INCLUDING DEFAULTS
    )
  `);
  await client.db.execute(sql`
    CREATE TEMP TABLE cloud_agent_worktrees (LIKE public.cloud_agent_worktrees INCLUDING DEFAULTS)
  `);
});

afterAll(async () => {
  if (client) await client.pool.end();
});

beforeEach(async () => {
  await client.db.execute(
    sql`TRUNCATE pg_temp.cli_sessions_v2, pg_temp.agent_briefing_context_preferences, pg_temp.cloud_agent_worktrees`
  );
  await client.db.insert(cli_sessions_v2).values({ session_id: sessionId, kilo_user_id: userId });
});

function summary(target: string): SessionLiveSummary {
  return { step: { verb: 'editing', target }, plan: null, changes: null, failure: null };
}

function persistBatch(activityMs: number, target: string) {
  const atIso = new Date(activityMs).toISOString();
  return persistLiveSessionColumns('unused', userId, sessionId, {
    lastActivityAtIso: atIso,
    liveSummary: { summary: summary(target), atIso },
  });
}

describe('CLI live session columns', () => {
  it('keeps the newer summary when an older batch lands after one dated ahead of the database', async () => {
    const aheadMs = Date.now() + 60 * 60_000;
    await persistBatch(aheadMs, 'newer.ts');
    await persistBatch(aheadMs - 1000, 'older.ts');
    const [row] = await client.db
      .select({
        last_activity_at: cli_sessions_v2.last_activity_at,
        live_summary: cli_sessions_v2.live_summary,
      })
      .from(cli_sessions_v2);
    expect(row?.live_summary).toEqual(summary('newer.ts'));
    expect(new Date(row?.last_activity_at ?? 0).getTime()).toBe(aheadMs);
  });

  it('skips physical UPDATE on no-op live columns while still invoking onPersistedSession', async () => {
    await client.db.insert(agent_briefing_context_preferences).values({
      kilo_user_id: userId,
      context_key: 'personal',
      organization_id: null,
      model: 'test-model',
      enabled: true,
    });

    const atIso = '2026-10-20T08:00:00.000Z';
    const excerpt = { messageId: 'm1', completedAt: atIso, text: 'done' };
    const onInitial = vi.fn();

    await expect(
      persistLiveSessionColumns(
        'unused',
        userId,
        sessionId,
        {
          costMicrodollars: 500,
          lastActivityAtIso: atIso,
          liveSummary: { summary: summary('first.ts'), atIso },
          briefingExcerpt: { excerpt, receivedAtIso: atIso },
        },
        undefined,
        onInitial
      )
    ).resolves.toBe(true);
    expect(onInitial).toHaveBeenCalledTimes(1);
    expect(onInitial).toHaveBeenCalledWith({ organizationId: null });

    const beforeNoOp = await client.db.execute<{ ctid: string; updated_at: string }>(
      sql`SELECT ctid::text AS ctid, updated_at::text AS updated_at FROM pg_temp.cli_sessions_v2 WHERE session_id = ${sessionId}`
    );
    const ctidBefore = beforeNoOp.rows[0]?.ctid;
    const updatedAtBefore = beforeNoOp.rows[0]?.updated_at;
    expect(ctidBefore).toBeTruthy();

    // Repeat with equal/lower cost, equal/older activity, identical summary, and identical excerpt.
    const onNoOp = vi.fn();
    await expect(
      persistLiveSessionColumns(
        'unused',
        userId,
        sessionId,
        {
          costMicrodollars: 400,
          lastActivityAtIso: '2026-10-20T07:59:59.000Z',
          liveSummary: { summary: summary('first.ts'), atIso },
          briefingExcerpt: { excerpt, receivedAtIso: atIso },
        },
        undefined,
        onNoOp
      )
    ).resolves.toBe(true);

    const afterNoOp = await client.db.execute<{ ctid: string; updated_at: string }>(
      sql`SELECT ctid::text AS ctid, updated_at::text AS updated_at FROM pg_temp.cli_sessions_v2 WHERE session_id = ${sessionId}`
    );
    // Zero-row UPDATE leaves the tuple version (ctid) and updated_at untouched.
    expect(afterNoOp.rows[0]?.ctid).toBe(ctidBefore);
    expect(afterNoOp.rows[0]?.updated_at).toBe(updatedAtBefore);
    // Fallback read-only SELECT still resolves the session for the callback.
    expect(onNoOp).toHaveBeenCalledTimes(1);
    expect(onNoOp).toHaveBeenCalledWith({ organizationId: null });

    // A distinct liveSummary at the exact same last_activity_at timestamp must still update.
    await expect(
      persistLiveSessionColumns('unused', userId, sessionId, {
        lastActivityAtIso: atIso,
        liveSummary: { summary: summary('second.ts'), atIso },
      })
    ).resolves.toBe(true);

    const [updated] = await client.db
      .select({
        live_summary: cli_sessions_v2.live_summary,
        total_cost_microdollars: cli_sessions_v2.total_cost_microdollars,
        briefing_excerpt: cli_sessions_v2.briefing_excerpt,
      })
      .from(cli_sessions_v2);
    expect(updated?.live_summary).toEqual(summary('second.ts'));
    expect(updated?.total_cost_microdollars).toBe(500);
    expect(updated?.briefing_excerpt).toEqual(excerpt);
  });

  it('heals a stale worktree activity on a zero-row session update without touching the session row', async () => {
    const atIso = '2026-10-20T08:00:00.000Z';
    // The session's own activity is already current, so the guarded UPDATE will
    // match zero rows; the linked worktree's activity lags behind by a day.
    await client.db
      .update(cli_sessions_v2)
      .set({
        cloud_agent_worktree_id: 'wt_stale',
        parent_session_id: null,
        last_activity_at: atIso,
      })
      .where(
        and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, userId))
      );
    await client.db.insert(cloud_agent_worktrees).values({
      worktree_id: 'wt_stale',
      kilo_user_id: userId,
      organization_id: null,
      last_activity_at: '2026-10-19T08:00:00.000Z',
    });

    const before = await client.db.execute<{ ctid: string; updated_at: string }>(
      sql`SELECT ctid::text AS ctid, updated_at::text AS updated_at FROM pg_temp.cli_sessions_v2 WHERE session_id = ${sessionId}`
    );
    expect(before.rows[0]?.ctid).toBeTruthy();

    await expect(
      persistLiveSessionColumns('unused', userId, sessionId, { lastActivityAtIso: atIso })
    ).resolves.toBe(true);

    // The zero-row UPDATE leaves the session tuple identity and updated_at untouched...
    const after = await client.db.execute<{ ctid: string; updated_at: string }>(
      sql`SELECT ctid::text AS ctid, updated_at::text AS updated_at FROM pg_temp.cli_sessions_v2 WHERE session_id = ${sessionId}`
    );
    expect(after.rows[0]?.ctid).toBe(before.rows[0]?.ctid);
    expect(after.rows[0]?.updated_at).toBe(before.rows[0]?.updated_at);

    // ...while the fallback read still drives workspace-activity repair forward.
    const [worktree] = await client.db
      .select({ last_activity_at: cloud_agent_worktrees.last_activity_at })
      .from(cloud_agent_worktrees)
      .where(eq(cloud_agent_worktrees.worktree_id, 'wt_stale'));
    expect(new Date(worktree?.last_activity_at ?? 0).getTime()).toBe(new Date(atIso).getTime());
  });
});
