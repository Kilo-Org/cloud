import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: unknown;

    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('@kilocode/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClient>();
  return { ...actual, getWorkerDb: vi.fn() };
});

vi.mock('../../src/dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({ notifySessionEvent: async () => undefined })),
}));

vi.mock('../../src/services/session-local-state', () => ({
  clearSessionLocalState: vi.fn(async () => undefined),
}));

vi.mock('../../src/services/session-access', () => ({
  resolveAccessibleKiloSession: vi.fn(async () => ({ accessible: true })),
  isPersonalDiffSession: vi.fn(() => false),
}));

const lifecycle = vi.hoisted(() => ({ tombstone: vi.fn() }));
vi.mock('../../src/services/session-sync-hosted-lifecycle', () => ({
  tombstoneSessionSyncSession: lifecycle.tombstone,
  updateSessionSyncMetadata: vi.fn(),
}));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import type { Env } from '../../src/env';
import { api } from '../../src/routes/api';

const owner = 'user-1';
const rootSessionId = 'ses_11111111111111111111111111';
const childSessionId = 'ses_22222222222222222222222222';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

let client: ReturnType<typeof createDrizzleClient>;
let testSchema: string;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The hosted delete write failure tests require a local PostgreSQL database');
  }
  const schema = `delete_write_${crypto.randomUUID().replaceAll('-', '')}`;
  client = createDrizzleClient({
    connectionString,
    poolConfig: { max: 2, options: `-c search_path=${schema}` },
    ssl: false,
  });
  testSchema = schema;
  vi.mocked(getWorkerDb).mockReturnValue(client.db);
  await client.db.execute(sql`CREATE SCHEMA ${sql.identifier(schema)}`);
  await client.db.execute(sql`
    CREATE TABLE cloud_agent_worktrees (
      worktree_id text PRIMARY KEY,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      folder_id uuid,
      name text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      runtime_locations jsonb NOT NULL DEFAULT '[]'::jsonb,
      deletion_manifest jsonb,
      deletion_sole_root_session_id text,
      deleted_session_ids text[] NOT NULL DEFAULT '{}'::text[],
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      version integer NOT NULL DEFAULT 0,
      title text,
      public_id uuid,
      parent_session_id text,
      organization_id uuid,
      profile_id uuid,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      ingest_scope_revision uuid,
      created_on_platform text NOT NULL DEFAULT 'unknown',
      git_url text,
      git_branch text,
      platform text,
      pr_url text,
      pr_number integer,
      pr_head_ref text,
      pr_head_sha text,
      pr_link_verified_at timestamptz,
      status text,
      status_updated_at timestamptz,
      status_transition_id text,
      last_activity_at timestamptz,
      total_cost_microdollars bigint,
      live_summary jsonb,
      briefing_excerpt jsonb,
      briefing_excerpt_scope_changed_at timestamptz,
      live_roster_fence uuid DEFAULT pg_catalog.gen_random_uuid(),
      live_roster_claim_incarnation text,
      live_roster_claim_fence uuid,
      live_roster_lease_expires_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (session_id, kilo_user_id)
    );
    CREATE TABLE cli_session_retirements (
      kilo_user_id text NOT NULL,
      session_id text NOT NULL,
      retired_at timestamptz NOT NULL DEFAULT now(),
      erase_root_session_id text NOT NULL,
      erase_after timestamptz,
      PRIMARY KEY (kilo_user_id, session_id)
    );
    CREATE TABLE shared_cloud_agent_sessions (
      public_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      kilo_user_id text NOT NULL,
      organization_id uuid,
      session_id text NOT NULL,
      cloud_agent_session_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz
    );
    CREATE TABLE operation_ledgers (
      id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
      kilo_user_id text NOT NULL,
      domain text NOT NULL,
      intent text NOT NULL,
      operation_key text NOT NULL,
      resource_key text,
      organization_id uuid,
      taxonomy text NOT NULL DEFAULT 'safe-retry',
      canonical_result jsonb,
      status text NOT NULL DEFAULT 'admitted',
      outcome_code text,
      settled_at timestamptz,
      lease_expires_at timestamptz NOT NULL DEFAULT now() + interval '2 minutes',
      expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
});

afterAll(async () => {
  if (testSchema) await client.db.execute(sql`DROP SCHEMA ${sql.identifier(testSchema)} CASCADE`);
  if (client) await client.pool.end();
});

beforeEach(async () => {
  lifecycle.tombstone.mockReset().mockResolvedValue('deleted');
  await client.db.execute(sql`
    TRUNCATE cli_sessions_v2, cli_session_retirements, operation_ledgers, cloud_agent_worktrees, shared_cloud_agent_sessions
  `);
});

afterEach(async () => {
  await client.db.execute(sql`DROP TRIGGER IF EXISTS fixture_ledger_failure ON operation_ledgers`);
  await client.db.execute(sql`DROP FUNCTION IF EXISTS fixture_ledger_failure()`);
});

/** Makes every ledger write raise an error that carries the row's owner and operation key. */
async function installLedgerFailure(
  operation: 'INSERT' | 'UPDATE',
  options: { onlyCompleted?: boolean } = {}
): Promise<void> {
  const conditional = options.onlyCompleted === true;
  await client.db.execute(sql`
    CREATE OR REPLACE FUNCTION fixture_ledger_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      ${sql.raw(conditional ? "IF NEW.status = 'completed' THEN" : '')}
      RAISE EXCEPTION 'ledger write failed for % %', NEW.kilo_user_id, NEW.operation_key;
      ${sql.raw(conditional ? 'END IF;' : '')}
      RETURN NEW;
    END
    $$
  `);
  await client.db.execute(
    sql.raw(
      `CREATE TRIGGER fixture_ledger_failure BEFORE ${operation} ON operation_ledgers FOR EACH ROW EXECUTE FUNCTION fixture_ledger_failure()`
    )
  );
}

function makeApp() {
  const app = new Hono<{
    Bindings: Env;
    Variables: { user_id: string };
  }>();
  app.use('*', async (c, next) => {
    c.set('user_id', owner);
    await next();
  });
  app.route('/api', api);
  return app;
}

function boundEnv(): Env {
  return { HYPERDRIVE: { connectionString: 'postgres://unused' } } as unknown as Env;
}

function loggedText(calls: unknown[][]): string {
  return calls
    .flat()
    .map(value => {
      if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack ?? ''}`;
      if (typeof value === 'string') return value;
      return JSON.stringify(value);
    })
    .join('\n');
}

function expectNoLeak(calls: unknown[][], identifiers: readonly string[]): void {
  const logged = loggedText(calls);
  for (const identifier of identifiers) expect(logged).not.toContain(identifier);
  expect(logged).not.toContain('ledger write failed');
}

/** Captures every console call so a leak check covers error, log and warn alike. */
function captureLogs() {
  const calls: unknown[][] = [];
  const capture = (...args: unknown[]) => {
    calls.push(args);
  };
  const error = vi.spyOn(console, 'error').mockImplementation(capture);
  const log = vi.spyOn(console, 'log').mockImplementation(capture);
  const warn = vi.spyOn(console, 'warn').mockImplementation(capture);
  return {
    error,
    calls,
    restore: () => {
      error.mockRestore();
      log.mockRestore();
      warn.mockRestore();
    },
  };
}

async function sessionIds(): Promise<string[]> {
  const result = await client.db.execute<{ session_id: string }>(sql`
    SELECT session_id FROM cli_sessions_v2 WHERE kilo_user_id = ${owner} ORDER BY session_id
  `);
  return result.rows.map(row => row.session_id);
}

describe('hosted delete write failures', () => {
  it('rolls back a generic tree delete when the ledger write fails and answers a retryable failure', async () => {
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2 (
        session_id, kilo_user_id, cloud_agent_session_id, parent_session_id
      ) VALUES
        (${rootSessionId}, ${owner}, ${cloudAgentSessionId}, NULL),
        (${childSessionId}, ${owner}, NULL, ${rootSessionId})
    `);
    await installLedgerFailure('INSERT');
    const logs = captureLogs();

    try {
      const response = await makeApp().request(
        `/api/session/${rootSessionId}`,
        { method: 'DELETE' },
        boundEnv()
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'session_delete_retry',
      });
      // The session rows and the fixture ledger write rolled back together.
      await expect(sessionIds()).resolves.toEqual([rootSessionId, childSessionId].sort());
      const ledger = await client.db.execute<{ count: number }>(sql`
        SELECT count(*)::int AS count FROM operation_ledgers WHERE kilo_user_id = ${owner}
      `);
      expect(ledger.rows[0]?.count).toBe(0);
      expect(logs.error.mock.calls).toStrictEqual([
        ['hosted_delete_failed', { route: 'http_delete', reason: 'database_error' }],
      ]);
      expectNoLeak(logs.calls, [owner, rootSessionId, childSessionId, cloudAgentSessionId]);
    } finally {
      logs.restore();
    }
  });

  it('rolls back a managed personal delete when its ledger update fails', async () => {
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, cloud_agent_session_id)
      VALUES (${rootSessionId}, ${owner}, ${cloudAgentSessionId})
    `);
    await client.db.execute(sql`
      INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id)
      VALUES (${owner}, ${rootSessionId}, ${rootSessionId})
    `);
    await client.db.execute(sql`
      INSERT INTO operation_ledgers (
        kilo_user_id, domain, intent, operation_key, resource_key, canonical_result, status
      ) VALUES (
        ${owner}, 'session', 'delete_managed_personal_session', ${rootSessionId},
        ${cloudAgentSessionId},
        ${JSON.stringify({
          kiloSessionId: rootSessionId,
          generation: null,
          runtimeAcknowledged: true,
        })}::jsonb,
        'admitted'
      )
    `);
    await installLedgerFailure('UPDATE');
    const logs = captureLogs();

    try {
      const response = await makeApp().request(
        `/api/session/${rootSessionId}/managed-personal?cloudAgentSessionId=${cloudAgentSessionId}`,
        { method: 'DELETE' },
        boundEnv()
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'session_delete_retry',
      });
      await expect(sessionIds()).resolves.toEqual([rootSessionId]);
      const [retirement] = (
        await client.db.execute<{ erase_after: string | null }>(sql`
          SELECT erase_after FROM cli_session_retirements
          WHERE kilo_user_id = ${owner} AND session_id = ${rootSessionId}
        `)
      ).rows;
      expect(retirement?.erase_after).toBeNull();
      expect(logs.error.mock.calls).toStrictEqual([
        ['hosted_delete_failed', { route: 'http_delete_personal', reason: 'database_error' }],
      ]);
      expectNoLeak(logs.calls, [owner, rootSessionId, cloudAgentSessionId]);
    } finally {
      logs.restore();
    }
  });

  it('sanitizes a failed settle after the managed delete committed', async () => {
    await client.db.execute(sql`
      INSERT INTO cli_sessions_v2 (session_id, kilo_user_id, cloud_agent_session_id)
      VALUES (${rootSessionId}, ${owner}, ${cloudAgentSessionId})
    `);
    await client.db.execute(sql`
      INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id)
      VALUES (${owner}, ${rootSessionId}, ${rootSessionId})
    `);
    await client.db.execute(sql`
      INSERT INTO operation_ledgers (
        kilo_user_id, domain, intent, operation_key, resource_key, canonical_result, status
      ) VALUES (
        ${owner}, 'session', 'delete_managed_personal_session', ${rootSessionId},
        ${cloudAgentSessionId},
        ${JSON.stringify({
          kiloSessionId: rootSessionId,
          generation: null,
          runtimeAcknowledged: true,
        })}::jsonb,
        'admitted'
      )
    `);
    await installLedgerFailure('UPDATE', { onlyCompleted: true });
    const logs = captureLogs();

    try {
      const response = await makeApp().request(
        `/api/session/${rootSessionId}/managed-personal?cloudAgentSessionId=${cloudAgentSessionId}`,
        { method: 'DELETE' },
        boundEnv()
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        success: false,
        error: 'session_delete_retry',
      });
      // The delete committed; only the ledger settlement is retryable.
      await expect(sessionIds()).resolves.toEqual([]);
      expect(lifecycle.tombstone).toHaveBeenCalledWith(
        expect.objectContaining({
          kiloUserId: owner,
          kiloSessionId: rootSessionId,
          cloudAgentSessionId,
        })
      );
      const [ledger] = (
        await client.db.execute<{ status: string }>(sql`
          SELECT status FROM operation_ledgers
          WHERE kilo_user_id = ${owner} AND operation_key = ${rootSessionId}
        `)
      ).rows;
      expect(ledger?.status).toBe('admitted');
      expect(logs.error.mock.calls).toStrictEqual([
        ['hosted_delete_failed', { route: 'http_delete_personal', reason: 'database_error' }],
      ]);
      expectNoLeak(logs.calls, [owner, rootSessionId, cloudAgentSessionId]);
    } finally {
      logs.restore();
    }
  });
});
