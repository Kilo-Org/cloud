import type * as DbClient from '@kilocode/db/client';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

const notifySessionEvent = vi.fn(async () => undefined);
vi.mock('../../src/dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(() => ({ notifySessionEvent })),
}));

vi.mock('../../src/services/session-local-state', () => ({
  clearSessionLocalState: vi.fn(async () => undefined),
}));

const lifecycle = vi.hoisted(() => ({ tombstone: vi.fn() }));
vi.mock('../../src/services/session-sync-hosted-lifecycle', () => ({
  tombstoneSessionSyncSession: lifecycle.tombstone,
  updateSessionSyncMetadata: vi.fn(),
}));

import { createDrizzleClient, getWorkerDb } from '@kilocode/db/client';
import type { Env } from '../../src/env';
import { api } from '../../src/routes/api';
import { clearSessionLocalState } from '../../src/services/session-local-state';
import { replayHostedDeletes } from '../../src/services/hosted-delete-ledger';
import { tombstoneSessionSyncSession } from '../../src/services/session-sync-hosted-lifecycle';

const owner = 'oauth/managed-delete-owner';
const rootSessionId = 'ses_manageddeletemanageddelet1';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';

let client: ReturnType<typeof createDrizzleClient>;
let testSchema: string;

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The managed delete tests require a local PostgreSQL database');
  }
  const schema = `managed_delete_${crypto.randomUUID().replaceAll('-', '')}`;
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
      deletion_started_at timestamptz,
      deletion_completed_at timestamptz,
      session_manifest jsonb NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE TABLE cli_sessions_v2 (
      session_id text NOT NULL,
      kilo_user_id text NOT NULL,
      organization_id uuid,
      parent_session_id text,
      cloud_agent_session_id text,
      cloud_agent_session_scope_id text,
      cloud_agent_worktree_id text,
      git_url text,
      git_branch text,
      created_on_platform text NOT NULL DEFAULT 'unknown',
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
  vi.mocked(tombstoneSessionSyncSession).mockReset();
  vi.mocked(clearSessionLocalState).mockReset().mockResolvedValue(undefined);
  notifySessionEvent.mockClear();
  await client.db.execute(sql`
    TRUNCATE cli_sessions_v2, cli_session_retirements, operation_ledgers, cloud_agent_worktrees, shared_cloud_agent_sessions
  `);
  await client.db.execute(sql`
    INSERT INTO cli_sessions_v2 (
      session_id, kilo_user_id, cloud_agent_session_id, organization_id,
      parent_session_id, cloud_agent_worktree_id
    ) VALUES (${rootSessionId}, ${owner}, ${cloudAgentSessionId}, NULL, NULL, NULL)
  `);
  await client.db.execute(sql`
    INSERT INTO cli_session_retirements (kilo_user_id, session_id, erase_root_session_id)
    VALUES (${owner}, ${rootSessionId}, ${rootSessionId})
  `);
  await client.db.execute(sql`
    INSERT INTO operation_ledgers (
      kilo_user_id, domain, intent, operation_key, resource_key, organization_id,
      canonical_result, status
    ) VALUES (
      ${owner}, 'session', 'delete_managed_personal_session', ${rootSessionId},
      ${cloudAgentSessionId}, NULL,
      ${JSON.stringify({ kiloSessionId: rootSessionId, generation: null, runtimeAcknowledged: true })}::jsonb,
      'admitted'
    )
  `);
});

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

const url = `/api/session/${rootSessionId}/managed-personal?cloudAgentSessionId=${cloudAgentSessionId}`;

async function ledgerStatus(): Promise<string | undefined> {
  const [row] = (
    await client.db.execute<{ status: string }>(sql`
      SELECT status FROM operation_ledgers
      WHERE kilo_user_id = ${owner} AND intent = 'delete_managed_personal_session'
    `)
  ).rows;
  return row?.status;
}

describe('managed personal delete settlement', () => {
  it('retries the tombstone from the ledger while local cleanup is still pending', async () => {
    vi.mocked(tombstoneSessionSyncSession)
      .mockResolvedValueOnce('failed')
      .mockResolvedValueOnce('deleted');
    // The local cleanup dependency stays unavailable, so the retirement worklist keeps its
    // erase_after set. The retry must not depend on that state.
    vi.mocked(clearSessionLocalState).mockRejectedValue(new Error('cleanup pending'));
    const app = makeApp();

    const first = await app.request(url, { method: 'DELETE' }, boundEnv());
    expect(first.status).toBe(409);
    await expect(first.json()).resolves.toEqual({
      success: false,
      error: 'session_delete_retry',
    });
    // The delete notification is a PostgreSQL-side effect and is not held back by the dependency.
    expect(notifySessionEvent).toHaveBeenCalledTimes(1);
    expect(await ledgerStatus()).toBe('admitted');
    const [retirement] = (
      await client.db.execute<{ erase_after: string | null }>(sql`
        SELECT erase_after FROM cli_session_retirements
        WHERE kilo_user_id = ${owner} AND session_id = ${rootSessionId}
      `)
    ).rows;
    expect(retirement?.erase_after).not.toBeNull();
    expect(tombstoneSessionSyncSession).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: owner,
        organizationId: null,
        kiloSessionId: rootSessionId,
        cloudAgentSessionId,
      })
    );

    const second = await app.request(url, { method: 'DELETE' }, boundEnv());
    // The hosted delete finished; the answer still reports the pending local cleanup.
    expect(second.status).toBe(202);
    await expect(second.json()).resolves.toEqual({ success: true, cleanup: 'pending' });
    expect(await ledgerStatus()).toBe('completed');
    expect(tombstoneSessionSyncSession).toHaveBeenCalledTimes(2);
  });

  it('settles after a successful tombstone', async () => {
    vi.mocked(tombstoneSessionSyncSession).mockResolvedValue('deleted');
    const app = makeApp();

    const response = await app.request(url, { method: 'DELETE' }, boundEnv());

    expect(response.status).toBe(200);
    expect(await ledgerStatus()).toBe('completed');
  });

  it('replays a committed hosted-delete record on the scheduled sweep', async () => {
    const deletedSessionId = 'ses_replayreplayreplayreplay1';
    const deletedCloudId = 'workspace_55555555-5555-4555-8555-555555555555';
    const operationKey = `delete_hosted:${deletedSessionId}`;
    await client.db.execute(sql`
      INSERT INTO operation_ledgers (
        kilo_user_id, domain, intent, operation_key, resource_key, organization_id,
        canonical_result, status, lease_expires_at
      ) VALUES (
        ${owner}, 'session', 'delete_hosted_session', ${operationKey}, ${deletedCloudId}, NULL,
        ${JSON.stringify({
          hostedBindings: [
            {
              kiloSessionId: deletedSessionId,
              organizationId: null,
              cloudAgentSessionId: deletedCloudId,
            },
          ],
        })}::jsonb,
        'reconcile_pending', now() - interval '1 minute'
      )
    `);
    vi.mocked(tombstoneSessionSyncSession).mockResolvedValue('deleted');

    await replayHostedDeletes(boundEnv(), Date.now() + 1_000);

    expect(tombstoneSessionSyncSession).toHaveBeenCalledWith(
      expect.objectContaining({
        kiloUserId: owner,
        organizationId: null,
        kiloSessionId: deletedSessionId,
        cloudAgentSessionId: deletedCloudId,
      })
    );
    const [record] = (
      await client.db.execute<{ status: string }>(sql`
        SELECT status FROM operation_ledgers WHERE operation_key = ${operationKey}
      `)
    ).rows;
    expect(record?.status).toBe('completed');
  });

  it('keeps a refused hosted-delete record admitted until the sweep settles it', async () => {
    const deletedSessionId = 'ses_sweep_retry_fixture';
    const deletedCloudId = 'workspace_66666666-6666-4666-8666-666666666666';
    const operationKey = `delete_hosted:${deletedSessionId}`;
    await client.db.execute(sql`
      INSERT INTO operation_ledgers (
        kilo_user_id, domain, intent, operation_key, resource_key, organization_id,
        canonical_result, status, lease_expires_at
      ) VALUES (
        ${owner}, 'session', 'delete_hosted_session', ${operationKey}, ${deletedCloudId}, NULL,
        ${JSON.stringify({
          hostedBindings: [
            {
              kiloSessionId: deletedSessionId,
              organizationId: null,
              cloudAgentSessionId: deletedCloudId,
            },
          ],
        })}::jsonb,
        'admitted', now() - interval '1 minute'
      )
    `);
    vi.mocked(tombstoneSessionSyncSession).mockResolvedValueOnce('failed');
    await replayHostedDeletes(boundEnv(), Date.now() + 1_000);

    const [refused] = (
      await client.db.execute<{ status: string }>(sql`
        SELECT status FROM operation_ledgers WHERE operation_key = ${operationKey}
      `)
    ).rows;
    expect(refused?.status).toBe('reconcile_pending');

    // A later sweep with a healthy dependency finishes the recorded binding.
    await client.db.execute(sql`
      UPDATE operation_ledgers SET lease_expires_at = now() - interval '1 minute'
      WHERE operation_key = ${operationKey}
    `);
    vi.mocked(tombstoneSessionSyncSession).mockResolvedValueOnce('deleted');
    await replayHostedDeletes(boundEnv(), Date.now() + 1_000);

    const [settled] = (
      await client.db.execute<{ status: string }>(sql`
        SELECT status FROM operation_ledgers WHERE operation_key = ${operationKey}
      `)
    ).rows;
    expect(settled?.status).toBe('completed');
  });
});
