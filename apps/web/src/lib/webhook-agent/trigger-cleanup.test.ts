import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_webhook_trigger_cleanups } from '@kilocode/db/schema';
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
});
