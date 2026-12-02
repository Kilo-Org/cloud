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

it('stops forwarding transcript events to an existing subscription while physical erase is held', async () => {
  const { sessionId, stub } = makeDestination();
  const other = makeDestination().sessionId;
  const key = `items/${owner}/${sessionId}/session/1`;
  await env.SESSION_INGEST_R2.put(key, '{}');
  await stub.ingest(
    [{ type: 'session', data: { title: 'Fixture transcript' } }],
    owner,
    sessionId,
    1,
    1,
    { session: key }
  );

  const connection = env.USER_CONNECTION_DO.getByName(owner);
  await runInDurableObject(connection, async (relay, state) => {
    const cli = new WebSocketPair();
    const viewer = new WebSocketPair();
    state.acceptWebSocket(cli[1], ['cli']);
    state.acceptWebSocket(viewer[1], ['web']);
    cli[1].serializeAttachment({
      role: 'cli',
      connectionId: 'cli',
      sessions: [],
      kiloUserId: owner,
    });
    viewer[1].serializeAttachment({
      role: 'web',
      connectionId: 'viewer',
      subscribedSessions: [sessionId, other],
      kiloUserId: owner,
    });
    cli[0].accept();
    viewer[0].accept();

    const frames: string[] = [];
    const before = Promise.withResolvers<void>();
    const after = Promise.withResolvers<void>();
    viewer[0].addEventListener('message', event => {
      const msg = JSON.parse(String(event.data));
      if (msg.type !== 'event') return;
      frames.push(msg.data.id);
      if (msg.data.id === 'before') before.resolve();
      if (msg.data.id === 'after') after.resolve();
    });
    const send = (id: string, messageId: string) =>
      relay.webSocketMessage(
        cli[1],
        JSON.stringify({
          type: 'event',
          sessionId: id,
          event: 'message.updated',
          data: { id: messageId },
        })
      );
    await send(sessionId, 'before');
    await before.promise;

    retirement.mockImplementation(async (_env, user, id) => user === owner && id === sessionId);
    try {
      await send(sessionId, 'private-before-notice');
      await relay.notifySessionEvent(
        {
          type: 'session.deleted',
          data: {
            source: 'v2',
            sessionId,
            parentSessionId: null,
            organizationId: null,
            gitUrl: null,
            gitBranch: null,
            createdOnPlatform: null,
            deletedAt: new Date().toISOString(),
          },
        },
        true
      );
      retirement.mockResolvedValue(false);
      await send(sessionId, 'private-after-notice');
      await send(other, 'after');
      await after.promise;
      expect(frames).toEqual(['before', 'after']);
    } finally {
      cli[0].close();
      viewer[0].close();
      retirement.mockResolvedValue(false);
    }
  });
  // Neither the committed ledger nor the event notice performed the physical erase.
  expect(await env.SESSION_INGEST_R2.head(key)).not.toBeNull();
  await stub.clear({ kiloUserId: owner, sessionId });
  expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
});
