import { createDrizzleClient } from '@kilocode/db/client';
import { purgeExpired } from '@kilocode/db/analytics-outbox';
import { admitOperation } from '@kilocode/db/operation-ledger';
import { cli_session_retirements, operation_ledgers } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { getPgDb } from '../../src/db/pg.js';
import { appRouter } from '../../src/router.js';
import { reconcilePersonalSessionDeletes } from '../../src/router/handlers/hosted-workspace-mutations.js';
import type { Env } from '../../src/types.js';

vi.mock('../../src/db/pg.js', () => ({ getPgDb: vi.fn() }));

it('advances eight failing expired leases so the ninth hosted delete completes after the generic sweep', async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  const { db, pool } = createDrizzleClient({ connectionString, ssl: false });
  let claimPauseStarted = false;
  let notifyClaimSelected!: () => void;
  const claimSelected = new Promise<void>(resolve => {
    notifyClaimSelected = resolve;
  });
  let releaseClaim!: () => void;
  const claimRelease = new Promise<void>(resolve => {
    releaseClaim = resolve;
  });
  pool.on('connect', client => {
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    client.query = (async (config: unknown, ...rest: unknown[]) => {
      const result = await query(config, ...rest);
      const text =
        typeof config === 'string'
          ? config
          : typeof (config as { text?: unknown } | null)?.text === 'string'
            ? (config as { text: string }).text
            : '';
      if (
        !claimPauseStarted &&
        /^\s*select\b/i.test(text) &&
        text.includes('"operation_ledgers"') &&
        text.includes('"cli_session_retirements"') &&
        /\bfor\s+update\b/i.test(text) &&
        /\bskip\s+locked\b/i.test(text)
      ) {
        claimPauseStarted = true;
        notifyClaimSelected();
        await claimRelease;
      }
      return result;
    }) as typeof client.query;
  });
  const ownerId = `fixture-${crypto.randomUUID()}`;
  const workspaceId = `worktree_${crypto.randomUUID()}`;
  const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const uncommittedKiloId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const generation = crypto.randomUUID();
  const operationKey = crypto.randomUUID();
  const ordinaryKey = crypto.randomUUID();
  const deleteHostedWorkspaceSession = vi.fn(async (input: { sessionId: string }) => {
    if (input.sessionId !== kiloSessionId) throw new Error('fixture Ingest unavailable');
    return { deleted: false };
  });
  const deletePersonalSessionIfCurrent = vi.fn(async () => true);
  const env = {
    SESSION_INGEST: { deleteHostedWorkspaceSession },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({ deletePersonalSessionIfCurrent }),
    },
  } as unknown as Env;
  vi.mocked(getPgDb).mockReturnValue(db);
  let firstRun: Promise<void> | undefined;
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
    const failing = Array.from({ length: 8 }, (_, index) => {
      const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
      return {
        ...intent,
        operation_key: crypto.randomUUID(),
        status: 'reconcile_pending',
        lease_expires_at: new Date(Date.now() - 120_000 + index * 1000).toISOString(),
        canonical_result: {
          kiloSessionId,
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
          generation: crypto.randomUUID(),
        },
      };
    });
    const inserted = await db
      .insert(operation_ledgers)
      .values([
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
        ...failing,
      ])
      .returning({ id: operation_ledgers.id, operation_key: operation_ledgers.operation_key });
    const probeId = inserted.find(row => row.operation_key === failing[0].operation_key)?.id;
    expect(probeId).toBeDefined();
    await db.insert(cli_session_retirements).values(
      [kiloSessionId, ...failing.map(row => row.canonical_result.kiloSessionId)].map(id => ({
        kilo_user_id: ownerId,
        session_id: id,
        erase_root_session_id: id,
      }))
    );
    await purgeExpired(db);
    const claimRun = reconcilePersonalSessionDeletes(env);
    firstRun = claimRun;
    const paused = await Promise.race([claimSelected.then(() => true), claimRun.then(() => false)]);
    // The claim must lock its selected rows before updating them. A nested LIMIT
    // subquery inside the UPDATE can be evaluated more than once and claim past the
    // batch bound, and leaves no row locks between selection and update.
    expect(paused).toBe(true);
    let lockError: unknown;
    try {
      await pool.query('SELECT 1 FROM operation_ledgers WHERE id = $1 FOR UPDATE NOWAIT', [
        probeId,
      ]);
    } catch (error) {
      lockError = error;
    }
    expect(lockError).toMatchObject({ code: '55P03' });
    releaseClaim();
    await claimRun;
    expect(deleteHostedWorkspaceSession).toHaveBeenCalledTimes(8);
    expect(
      new Set(deleteHostedWorkspaceSession.mock.calls.map(([input]) => input.sessionId)).size
    ).toBe(8);
    expect(deletePersonalSessionIfCurrent).not.toHaveBeenCalled();
    await reconcilePersonalSessionDeletes(env);
    expect(deleteHostedWorkspaceSession).toHaveBeenLastCalledWith({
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
    expect(rows.filter(row => row.status === 'reconcile_pending')).toHaveLength(8);
    expect(rows.filter(row => row.status === 'admitted')).toHaveLength(1);
  } finally {
    releaseClaim();
    await firstRun?.catch(() => undefined);
    await db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, ownerId));
    await db
      .delete(cli_session_retirements)
      .where(eq(cli_session_retirements.kilo_user_id, ownerId));
    await pool.end();
  }
});

it('resumes an abandoned managed reservation from its exact receipt and never erases before acknowledgment', async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  const { db, pool } = createDrizzleClient({ connectionString, ssl: false });
  vi.mocked(getPgDb).mockReturnValue(db);
  const ownerId = `fixture-${crypto.randomUUID()}`;
  const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const generation = crypto.randomUUID();
  const deadline = new Date(Date.now() - 30_000).toISOString();
  const deletePersonalSessionIfCurrent = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  const confirmManagedPersonalSessionTeardown = vi.fn().mockResolvedValue(undefined);
  const eraseManagedPersonalSession = vi.fn().mockResolvedValue(undefined);
  const env = {
    SESSION_INGEST: { confirmManagedPersonalSessionTeardown, eraseManagedPersonalSession },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({ deletePersonalSessionIfCurrent }),
    },
  } as unknown as Env;
  try {
    await db.insert(operation_ledgers).values({
      kilo_user_id: ownerId,
      domain: 'session',
      intent: 'delete_managed_personal_session',
      operation_key: kiloSessionId,
      resource_key: cloudAgentSessionId,
      taxonomy: 'safe-retry',
      lease_expires_at: deadline,
      expires_at: deadline,
      canonical_result: { kiloSessionId, generation },
    });
    await db.insert(cli_session_retirements).values({
      kilo_user_id: ownerId,
      session_id: kiloSessionId,
      erase_root_session_id: kiloSessionId,
    });
    await purgeExpired(db);
    await reconcilePersonalSessionDeletes(env);
    expect(confirmManagedPersonalSessionTeardown).not.toHaveBeenCalled();
    expect(eraseManagedPersonalSession).not.toHaveBeenCalled();

    await db
      .update(operation_ledgers)
      .set({ lease_expires_at: deadline })
      .where(eq(operation_ledgers.kilo_user_id, ownerId));
    await reconcilePersonalSessionDeletes(env);
    expect(deletePersonalSessionIfCurrent).toHaveBeenNthCalledWith(2, {
      ownerId,
      cloudAgentSessionId,
      kiloSessionId,
      generation,
    });
    expect(confirmManagedPersonalSessionTeardown).toHaveBeenCalledExactlyOnceWith({
      kiloUserId: ownerId,
      cloudAgentSessionId,
      sessionId: kiloSessionId,
      generation,
    });
    expect(eraseManagedPersonalSession).toHaveBeenCalledExactlyOnceWith({
      kiloUserId: ownerId,
      cloudAgentSessionId,
      sessionId: kiloSessionId,
    });
    expect(confirmManagedPersonalSessionTeardown).toHaveBeenCalledBefore(
      eraseManagedPersonalSession
    );
  } finally {
    await db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, ownerId));
    await db
      .delete(cli_session_retirements)
      .where(eq(cli_session_retirements.kilo_user_id, ownerId));
    await pool.end();
  }
});

it('foreground replay claims the original expired hosted journal without generic readmission', async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated local database');
  }
  const { db, pool } = createDrizzleClient({ connectionString, ssl: false });
  vi.mocked(getPgDb).mockReturnValue(db);
  const ownerId = `fixture-${crypto.randomUUID()}`;
  const workspaceId = `worktree_${crypto.randomUUID()}` as const;
  const cloudAgentSessionId = `workspace_${crypto.randomUUID()}` as const;
  const kiloSessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const operationKey = crypto.randomUUID();
  const generation = crypto.randomUUID();
  const deadline = new Date(Date.now() - 30_000).toISOString();
  const deleteHostedWorkspaceSession = vi.fn().mockResolvedValue({ success: true });
  const deletePersonalSessionIfCurrent = vi.fn().mockResolvedValue(true);
  const env = {
    SESSION_INGEST: { deleteHostedWorkspaceSession },
    SANDBOX_SESSION: {
      idFromName: (name: string) => name,
      get: () => ({ deletePersonalSessionIfCurrent }),
    },
  } as unknown as Env;
  try {
    const progress = { cloudAgentSessionId, kiloSessionId, generation };
    const [original] = await db
      .insert(operation_ledgers)
      .values({
        kilo_user_id: ownerId,
        domain: 'session',
        intent: 'delete_workspace_session',
        operation_key: operationKey,
        resource_key: workspaceId,
        taxonomy: 'safe-retry',
        status: 'reconcile_pending',
        lease_expires_at: deadline,
        expires_at: deadline,
        canonical_result: progress,
      })
      .returning({ id: operation_ledgers.id });
    if (!original) throw new Error('Hosted deletion journal was not seeded');
    await db.insert(cli_session_retirements).values({
      kilo_user_id: ownerId,
      session_id: kiloSessionId,
      erase_root_session_id: kiloSessionId,
    });
    await expect(
      admitOperation(db, {
        userId: ownerId,
        orgId: crypto.randomUUID(),
        domain: 'session',
        intent: 'delete_workspace_session',
        operationKey,
        resourceKey: workspaceId,
        taxonomy: 'safe-retry',
        leaseSeconds: 120,
      })
    ).resolves.toMatchObject({ admission: 'organization_mismatch' });

    const caller = appRouter.createCaller({
      env,
      userId: ownerId,
      authToken: '',
      utsHostedWorkspaceDeleteUserId: ownerId,
      request: new Request('http://localhost/trpc/deleteHostedWorkspaceSession'),
    });
    await expect(
      caller.deleteHostedWorkspaceSession({
        workspaceId,
        sessionId: cloudAgentSessionId,
        kiloSessionId,
        operationKey,
      })
    ).resolves.toMatchObject({ cleanup: 'complete' });
    expect(deletePersonalSessionIfCurrent).toHaveBeenCalledExactlyOnceWith({
      ownerId,
      workspaceId,
      cloudAgentSessionId,
      kiloSessionId,
      generation,
    });
    const [final] = await db
      .select()
      .from(operation_ledgers)
      .where(eq(operation_ledgers.kilo_user_id, ownerId));
    expect(final).toMatchObject({
      id: original.id,
      canonical_result: progress,
      status: 'completed',
    });
  } finally {
    await db.delete(operation_ledgers).where(eq(operation_ledgers.kilo_user_id, ownerId));
    await db
      .delete(cli_session_retirements)
      .where(eq(cli_session_retirements.kilo_user_id, ownerId));
    await pool.end();
  }
});
