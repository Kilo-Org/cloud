import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';

const rowState = vi.hoisted(() => ({ exists: true }));

vi.mock('../../src/services/session-row', () => ({
  sessionRowExists: vi.fn(async () => rowState.exists),
}));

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
    rowState.exists = true;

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
    rowState.exists = false;

    await expect(stub.isRetired(kiloUserId, sessionId)).resolves.toBe(true);
    expect(await stub.isDeleted()).toBe(true);
    await expect(stub.ingest([item], kiloUserId, sessionId, 1, 1)).resolves.toMatchObject({
      accepted: false,
      reason: 'deleted',
    });
  });
});
