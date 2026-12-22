/* eslint-disable drizzle/enforce-delete-with-where */
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  cloud_agent_webhook_trigger_cleanups,
  cloud_agent_webhook_triggers,
} from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { deleteWorkerTrigger, isWebhookAgentConfigured } from './webhook-agent-client';
import {
  completeWebhookTriggerCleanup,
  enqueueWebhookTriggerCleanups,
  processWebhookTriggerCleanups,
} from './trigger-cleanup';

jest.mock('./webhook-agent-client', () => ({
  isWebhookAgentConfigured: jest.fn(() => true),
  deleteWorkerTrigger: jest.fn(async () => ({ success: true })),
}));

const mockIsWebhookAgentConfigured = jest.mocked(isWebhookAgentConfigured);
const mockDeleteWorkerTrigger = jest.mocked(deleteWorkerTrigger);

afterEach(async () => {
  mockIsWebhookAgentConfigured.mockReset().mockReturnValue(true);
  mockDeleteWorkerTrigger.mockReset().mockResolvedValue({ success: true });
  await db.delete(cloud_agent_webhook_trigger_cleanups);
});

describe('webhook trigger cleanup queue', () => {
  it('retries unsuccessful and rejected worker deletions with backoff', async () => {
    await enqueueWebhookTriggerCleanups(db, [
      { userId: 'user-a', triggerId: 'first' },
      { userId: 'user-a', triggerId: 'first' },
      { userId: 'user-a', triggerId: 'second' },
      { userId: 'user-a', triggerId: 'third' },
    ]);
    mockDeleteWorkerTrigger.mockImplementation(async (_userId, _organizationId, triggerId) => {
      if (triggerId === 'first') return { success: false, error: 'worker unavailable' };
      if (triggerId === 'second') throw new Error('worker unreachable');
      return { success: true };
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date(Date.now() + 60_000);
    try {
      await expect(processWebhookTriggerCleanups({ now })).resolves.toEqual({
        processed: 3,
        deleted: 1,
        failed: 2,
      });
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }

    const rows = await db.select().from(cloud_agent_webhook_trigger_cleanups);
    expect(rows.map(row => row.trigger_id).sort()).toEqual(['first', 'second']);
    for (const row of rows) {
      expect(row.attempts).toBe(1);
      expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(now.getTime());
    }
  });

  it('keeps the queued row after an unsuccessful immediate attempt until a retry succeeds', async () => {
    await enqueueWebhookTriggerCleanups(db, [{ userId: 'user-a', triggerId: 'named-trigger' }]);
    mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(
        completeWebhookTriggerCleanup('user-a', 'named-trigger', { now: new Date() })
      ).resolves.toBe(false);
    } finally {
      warn.mockRestore();
    }
    await expect(db.select().from(cloud_agent_webhook_trigger_cleanups)).resolves.toEqual([
      expect.objectContaining({ trigger_id: 'named-trigger', attempts: 1 }),
    ]);

    mockDeleteWorkerTrigger.mockResolvedValueOnce({ success: true });
    const retryAt = new Date(Date.now() + 60 * 60 * 1000);
    await expect(processWebhookTriggerCleanups({ now: retryAt })).resolves.toEqual({
      processed: 1,
      deleted: 1,
      failed: 0,
    });
    await expect(db.select().from(cloud_agent_webhook_trigger_cleanups)).resolves.toEqual([]);
  });

  it('keeps queued rows due without calling the worker while agents are not configured', async () => {
    await enqueueWebhookTriggerCleanups(db, [{ userId: 'user-a', triggerId: 'queued-trigger' }]);
    mockIsWebhookAgentConfigured.mockReturnValue(false);

    await expect(
      processWebhookTriggerCleanups({ now: new Date(Date.now() + 60_000) })
    ).resolves.toEqual({ processed: 0, deleted: 0, failed: 0 });
    await expect(completeWebhookTriggerCleanup('user-a', 'queued-trigger')).resolves.toBe(false);
    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    await expect(db.select().from(cloud_agent_webhook_trigger_cleanups)).resolves.toEqual([
      expect.objectContaining({ trigger_id: 'queued-trigger', attempts: 0 }),
    ]);
  });

  it('drops a queued cleanup when a personal trigger with the same name exists again', async () => {
    const user = await insertTestUser();
    const triggerId = `recreated-${user.id}`;
    await enqueueWebhookTriggerCleanups(db, [{ userId: user.id, triggerId }]);
    await db.insert(cloud_agent_webhook_triggers).values({
      trigger_id: triggerId,
      user_id: user.id,
      github_repo: 'owner/recreated',
    });

    await expect(
      processWebhookTriggerCleanups({ now: new Date(Date.now() + 60_000) })
    ).resolves.toEqual({ processed: 1, deleted: 1, failed: 0 });
    expect(mockDeleteWorkerTrigger).not.toHaveBeenCalled();
    await expect(db.select().from(cloud_agent_webhook_trigger_cleanups)).resolves.toEqual([]);
    await expect(
      db
        .select({ trigger_id: cloud_agent_webhook_triggers.trigger_id })
        .from(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.user_id, user.id))
    ).resolves.toEqual([{ trigger_id: triggerId }]);

    await db
      .delete(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.user_id, user.id));
  });

  it('claims due rows so concurrent runs do not duplicate worker deletions', async () => {
    const userId = 'user-claimed';
    const triggerId = 'claimed-trigger';
    await enqueueWebhookTriggerCleanups(db, [{ userId, triggerId }]);
    let signalFirstDeleteStarted: (() => void) | undefined;
    const firstDeleteStarted = new Promise<void>(resolve => {
      signalFirstDeleteStarted = resolve;
    });
    let releaseFirstDelete: (() => void) | undefined;
    const firstDeleteGate = new Promise<void>(resolve => {
      releaseFirstDelete = resolve;
    });
    let workerDeleteCalls = 0;
    mockDeleteWorkerTrigger.mockImplementation(async () => {
      workerDeleteCalls += 1;
      if (workerDeleteCalls === 1) {
        signalFirstDeleteStarted?.();
        await firstDeleteGate;
      }
      return { success: true };
    });

    const now = new Date(Date.now() + 60_000);
    const firstRun = processWebhookTriggerCleanups({ now });
    await firstDeleteStarted;
    const secondSummary = await processWebhookTriggerCleanups({ now });
    releaseFirstDelete?.();
    const firstSummary = await firstRun;

    expect(workerDeleteCalls).toBe(1);
    expect(secondSummary).toEqual({ processed: 0, deleted: 0, failed: 0 });
    expect(firstSummary).toEqual({ processed: 1, deleted: 1, failed: 0 });
    await expect(db.select().from(cloud_agent_webhook_trigger_cleanups)).resolves.toEqual([]);
  });

  it('increments attempts atomically when cleanups run concurrently', async () => {
    const userId = 'user-concurrent';
    const triggerId = 'concurrent-trigger';
    await enqueueWebhookTriggerCleanups(db, [{ userId, triggerId }]);
    mockDeleteWorkerTrigger.mockResolvedValue({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await Promise.all([
        completeWebhookTriggerCleanup(userId, triggerId, { now: new Date() }),
        completeWebhookTriggerCleanup(userId, triggerId, { now: new Date() }),
      ]);
    } finally {
      warn.mockRestore();
    }

    const [row] = await db
      .select()
      .from(cloud_agent_webhook_trigger_cleanups)
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
    expect(row?.attempts).toBe(2);
  });

  it('caps retry backoff at 24 hours', async () => {
    const userId = 'user-backoff';
    const triggerId = 'backoff-trigger';
    await enqueueWebhookTriggerCleanups(db, [{ userId, triggerId }]);
    await db
      .update(cloud_agent_webhook_trigger_cleanups)
      .set({ attempts: 12 })
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
    mockDeleteWorkerTrigger.mockResolvedValue({ success: false, error: 'worker unavailable' });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const now = new Date();
    try {
      await expect(completeWebhookTriggerCleanup(userId, triggerId, { now })).resolves.toBe(false);
    } finally {
      warn.mockRestore();
    }

    const [row] = await db
      .select()
      .from(cloud_agent_webhook_trigger_cleanups)
      .where(
        and(
          eq(cloud_agent_webhook_trigger_cleanups.user_id, userId),
          eq(cloud_agent_webhook_trigger_cleanups.trigger_id, triggerId)
        )
      );
    expect(row?.attempts).toBe(13);
    expect(new Date(row?.next_attempt_at ?? 0).getTime() - now.getTime()).toBe(24 * 60 * 60 * 1000);
  });
});
