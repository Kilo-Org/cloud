import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCommittedSessionRetirement } from '../../src/services/session-creation-fence';

const owner = 'oauth/retirement-fixture';

function makeDestination() {
  const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const stub = env.SESSION_INGEST_DO.getByName(`${owner}/${sessionId}`);
  const stage = { sourceSessionId: 'ses_source', destinationSessionId: sessionId };
  return { sessionId, stub, stage };
}

const retirement = vi.mocked(readCommittedSessionRetirement);
afterEach(() => retirement.mockResolvedValue(false));

describe('SessionIngestDO committed retirement', () => {
  it('refuses ingest before physical erasure reaches the object', async () => {
    const { sessionId, stub } = makeDestination();
    retirement.mockResolvedValue(true);
    expect(await stub.isDeleted()).toBe(false);
    const item = { type: 'message' as const, data: { id: 'msg_retired_1', content: 'x' } };
    await expect(stub.ingest([item], owner, sessionId, 1, 1)).resolves.toMatchObject({
      accepted: false,
      reason: 'deleted',
    });
  });

  it.each(['batch', 'verification', 'finalize', 'R2 body', 'reset'] as const)(
    'refuses clone %s after SQL retirement but before the local clear',
    async operation => {
      const { sessionId, stub, stage } = makeDestination();
      const batch = { ...stage, rows: [], nextCursor: null, rollingDigest: '', copiedItemCount: 0 };
      await stub.stageCloneBatch(owner, batch);
      retirement.mockResolvedValue(true);
      expect(await stub.isDeleted()).toBe(false);

      await runInDurableObject(stub, async instance => {
        const key = `items/${owner}/${sessionId}/clone/message/msg_retired_1`;
        if (operation === 'R2 body') {
          await expect(instance.stageCloneR2Object(owner, sessionId, key, '{}')).resolves.toBe(
            false
          );
          expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
        } else {
          const write =
            operation === 'batch'
              ? instance.stageCloneBatch(owner, batch)
              : operation === 'verification'
                ? instance.stageCloneVerification(owner, {
                    ...stage,
                    verifyCursor: null,
                    verifyChain: '',
                    verifyRows: 0,
                  })
                : operation === 'finalize'
                  ? instance.finalizeCloneStage(owner, {
                      ...stage,
                      finalDigest: '',
                      finalItemCount: 0,
                    })
                  : instance.resetCloneStage(owner, sessionId);
          await expect(write).rejects.toThrow('Session deleted');
        }
        expect(instance.inspectCloneStage(stage)).toMatchObject({ status: 'in_progress' });
      });
    }
  );
});
