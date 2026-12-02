import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

const lookup = vi.hoisted(() => vi.fn<() => Promise<boolean>>());

vi.mock('../../src/services/session-row', () => ({ sessionRowExists: lookup }));

function getStub(kiloUserId: string, sessionId: string) {
  const id = env.SESSION_INGEST_DO.idFromName(`${kiloUserId}/${sessionId}`);
  return env.SESSION_INGEST_DO.get(id);
}

const item = { type: 'message' as const, data: { id: 'msg_pending_1', content: 'x' } };

describe('SessionIngestDO pending delete fence', () => {
  it('clears a rolled-back pending mark and accepts ingest', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_pending_ok_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const stub = getStub(kiloUserId, sessionId);
    await stub.seal('gen-rolled-back');
    lookup.mockResolvedValue(true);

    await expect(stub.isRetired(kiloUserId, sessionId)).resolves.toBe(false);
    await expect(stub.ingest([item], kiloUserId, sessionId, 1, 1)).resolves.toMatchObject({
      accepted: true,
    });
  });

  it('makes a pending delete permanent when the row is gone and refuses ingest', async () => {
    const suffix = crypto.randomUUID().replaceAll('-', '');
    const kiloUserId = `usr_pending_dead_${suffix}`;
    const sessionId = `ses_${suffix.slice(0, 26)}`;
    const stub = getStub(kiloUserId, sessionId);
    await stub.seal('gen-committed');
    lookup.mockResolvedValue(false);

    await expect(stub.isRetired(kiloUserId, sessionId)).resolves.toBe(true);
    expect(await stub.isDeleted()).toBe(true);
    await expect(stub.ingest([item], kiloUserId, sessionId, 1, 1)).resolves.toMatchObject({
      accepted: false,
      reason: 'deleted',
    });
  });

  it('does not clear a newer seal with a stale positive retirement probe', async () => {
    const kiloUserId = 'usr_pending_new_generation';
    const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
    const stub = getStub(kiloUserId, sessionId);
    await runInDurableObject(stub, async instance => {
      const started = Promise.withResolvers<void>();
      const firstLookup = Promise.withResolvers<boolean>();
      lookup.mockResolvedValue(false).mockImplementationOnce(() => {
        started.resolve();
        return firstLookup.promise;
      });

      await instance.seal('rolled-back');
      const probe = instance.isRetired(kiloUserId, sessionId);
      await started.promise;
      await instance.seal('committed', [{ sessionId, generation: 'committed' }]);
      firstLookup.resolve(true);

      expect(await probe).toBe(true);
      expect(await instance.pendingErase()).toEqual([{ sessionId, generation: 'committed' }]);
      expect(await instance.retire('committed')).toBe(true);
    });
  });
});
