import { createDrizzleClient } from '@kilocode/db/client';
import { purgeExpired } from '@kilocode/db/analytics-outbox';
import { cli_session_retirements, operation_ledgers } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { getPgDb } from '../../src/db/pg.js';
import { reconcileHostedWorkspaceSessionDeletes } from '../../src/router/handlers/hosted-workspace-mutations.js';
import type { Env } from '../../src/types.js';

vi.mock('../../src/db/pg.js', () => ({ getPgDb: vi.fn() }));

it('reconciles an expired hosted delete after the generic sweep without a workspace or browser', async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  const { db, pool } = createDrizzleClient({ connectionString, ssl: false });
  const ownerId = `fixture-${crypto.randomUUID()}`;
  const workspaceId = `worktree_${crypto.randomUUID()}`;
  const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const uncommittedKiloId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const generation = crypto.randomUUID();
  const operationKey = crypto.randomUUID();
  const ordinaryKey = crypto.randomUUID();
  const deleteHostedWorkspaceSession = vi.fn(async () => ({ deleted: false }));
  const deletePersonalSessionIfCurrent = vi.fn(async () => true);
  const env = {
    UTS_HOSTED_WORKSPACE_DELETE_ACCEPT: 'true',
    SESSION_INGEST: { deleteHostedWorkspaceSession },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({ deletePersonalSessionIfCurrent }),
    },
  } as unknown as Env;
  vi.mocked(getPgDb).mockReturnValue(db);
  try {
    const intent = {
      domain: 'session',
      intent: 'delete_workspace_session',
      kilo_user_id: ownerId,
      resource_key: workspaceId,
      taxonomy: 'safe-retry',
      status: 'admitted',
      lease_expires_at: new Date(Date.now() - 10_000).toISOString(),
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    };
    await db.insert(operation_ledgers).values([
      {
        ...intent,
        operation_key: operationKey,
        status: 'reconcile_pending',
        canonical_result: { cloudAgentSessionId, kiloSessionId, generation },
      },
      {
        ...intent,
        operation_key: crypto.randomUUID(),
        canonical_result: { cloudAgentSessionId, kiloSessionId: uncommittedKiloId, generation },
      },
      { ...intent, operation_key: ordinaryKey, intent: 'create_workspace_session' },
    ]);
    await db.insert(cli_session_retirements).values({
      kilo_user_id: ownerId,
      session_id: kiloSessionId,
      erase_root_session_id: kiloSessionId,
    });
    await purgeExpired(db);
    await reconcileHostedWorkspaceSessionDeletes(env);
    expect(deleteHostedWorkspaceSession).toHaveBeenCalledExactlyOnceWith({
      kiloUserId: ownerId,
      workspaceId,
      sessionId: kiloSessionId,
      cloudAgentSessionId,
      requirePersonalSubtree: true,
    });
    expect(deletePersonalSessionIfCurrent).toHaveBeenCalledExactlyOnceWith({
      ownerId,
      workspaceId,
      cloudAgentSessionId,
      kiloSessionId,
      generation,
    });
    const rows = await db
      .select({ key: operation_ledgers.operation_key, status: operation_ledgers.status })
      .from(operation_ledgers)
      .where(eq(operation_ledgers.kilo_user_id, ownerId));
    expect(rows.find(row => row.key === operationKey)?.status).toBe('completed');
    expect(rows.find(row => row.key === ordinaryKey)?.status).toBe('failed');
    expect(rows.find(row => row.key !== operationKey && row.key !== ordinaryKey)?.status).toBe(
      'admitted'
    );
  } finally {
    await db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, ownerId));
    await db
      .delete(cli_session_retirements)
      .where(eq(cli_session_retirements.kilo_user_id, ownerId));
    await pool.end();
  }
});
