import { env, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  readCommittedSessionRetirement,
  sendWithSessionRetirementFence,
} from '../../src/services/session-creation-fence';
import { getSessionAccessCacheDO } from '../../src/dos/SessionAccessCacheDO';

const owner = 'oauth/retirement-fixture';

function makeDestination() {
  const sessionId = `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;
  const stub = env.SESSION_INGEST_DO.getByName(`${owner}/${sessionId}`);
  const stage = { sourceSessionId: 'ses_source', destinationSessionId: sessionId };
  return { sessionId, stub, stage };
}

const retirement = vi.mocked(readCommittedSessionRetirement);
const fence = vi.mocked(sendWithSessionRetirementFence);
afterEach(() => {
  retirement.mockResolvedValue(false);
  fence.mockReset().mockImplementation(async (_db, _owner, _ids, send) => send(new Set()));
});

type RelaySocketPair = { 0: WebSocket; 1: WebSocket };

/**
 * Close a relay fixture's sockets inside the test. Closing a socket queues a
 * `webSocketClose` event on the Durable Object; when that handler runs after
 * the test file has finished, its console output races Vitest's environment
 * teardown. Run the handler here, then detach the sockets so the queued event
 * has nothing left to resume.
 */
async function closeRelaySockets(
  relay: {
    webSocketClose(
      ws: WebSocket,
      code: number,
      reason: string,
      wasClean: boolean
    ): void | Promise<void>;
  },
  ...pairs: RelaySocketPair[]
) {
  for (const pair of pairs) await relay.webSocketClose(pair[1], 1000, '', true);
  for (const pair of pairs) {
    pair[1].serializeAttachment(null);
    pair[1].close();
    pair[0].close();
  }
}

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
    const previous = {
      USER_BEARER_ACCEPT: relay['env'].USER_BEARER_ACCEPT,
      SESSION_INGEST_UTS_DELETE: relay['env'].SESSION_INGEST_UTS_DELETE,
    };
    Object.assign(relay['env'], {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      SESSION_INGEST_UTS_DELETE: 'legacy-and-uts',
    });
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

    fence.mockImplementation(async (_db, _owner, ids, send) => {
      send(new Set(ids.filter(id => id === sessionId)));
    });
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
      fence.mockImplementation(async (_db, _owner, _ids, send) => send(new Set()));
      await send(sessionId, 'private-after-notice');
      await send(other, 'after');
      await after.promise;
      expect(frames).toEqual(['before', 'after']);
    } finally {
      await closeRelaySockets(relay, cli, viewer);
      Object.assign(relay['env'], previous);
    }
  });
  // Neither the committed ledger nor the event notice performed the physical erase.
  expect(await env.SESSION_INGEST_R2.head(key)).not.toBeNull();
  await stub.clear({ kiloUserId: owner, sessionId });
  expect(await env.SESSION_INGEST_R2.head(key)).toBeNull();
});

async function withRelayFixture(
  enabled: boolean,
  run: (fixture: {
    emit(id: string, label: string, parent?: string, event?: string, body?: string): Promise<void>;
    viewer: WebSocket;
    replayApproval(body?: string): Promise<{ approval: unknown; next: string }>;
    received: string[];
    done: Promise<void>;
    close: Promise<number>;
  }) => Promise<void>
) {
  const kiloUserId = `relay-${crypto.randomUUID()}`;
  await runInDurableObject(env.USER_CONNECTION_DO.getByName(kiloUserId), async (relay, state) => {
    const previous = {
      USER_BEARER_ACCEPT: relay['env'].USER_BEARER_ACCEPT,
      SESSION_INGEST_UTS_DELETE: relay['env'].SESSION_INGEST_UTS_DELETE,
    };
    Object.assign(relay['env'], {
      USER_BEARER_ACCEPT: 'legacy-and-uts',
      SESSION_INGEST_UTS_DELETE: enabled ? 'legacy-and-uts' : undefined,
    });
    const cli = new WebSocketPair();
    const web = new WebSocketPair();
    state.acceptWebSocket(cli[1], ['cli']);
    state.acceptWebSocket(web[1], ['web']);
    cli[1].serializeAttachment({ role: 'cli', connectionId: 'cli', sessions: [], kiloUserId });
    web[1].serializeAttachment({
      role: 'web',
      connectionId: 'web',
      subscribedSessions: ['alpha', 'beta'],
      kiloUserId,
    });
    cli[0].accept();
    web[0].accept();
    const received: string[] = [];
    const done = Promise.withResolvers<void>();
    const close = Promise.withResolvers<number>();
    web[0].addEventListener('message', event => {
      const payload = JSON.parse(String(event.data));
      if (payload.type !== 'event') return;
      if (payload.event === 'session.transcript.invalidate') expect(payload.data).toBeNull();
      received.push(payload.data?.id ?? payload.event);
      if (payload.data?.id === 'done') done.resolve();
    });
    web[0].addEventListener('close', event => {
      close.resolve(event.code);
    });
    const emit = (
      sessionId: string,
      id: string,
      parentSessionId?: string,
      event = 'message.updated',
      body?: string
    ) =>
      relay.webSocketMessage(
        cli[1],
        JSON.stringify({
          type: 'event',
          sessionId,
          parentSessionId,
          event,
          data:
            event === 'permission.asked'
              ? { id, permission: 'edit', patterns: [body ?? 'file.ts'], metadata: {}, always: [] }
              : { id, body },
        })
      );
    let subscribed = true;
    let pendingApproval: string | undefined;
    cli[0].addEventListener('message', event => {
      const payload = JSON.parse(String(event.data));
      if (payload.sessionId !== 'alpha') return;
      if (payload.type === 'unsubscribe') subscribed = false;
      if (payload.type !== 'subscribe' || subscribed) return;
      subscribed = true;
      state.waitUntil(emit('alpha', 'approval', undefined, 'permission.asked', pendingApproval));
    });
    try {
      await run({
        emit,
        viewer: web[1],
        async replayApproval(body) {
          pendingApproval = body;
          await getSessionAccessCacheDO(env, { kiloUserId }).putValidated({
            sessionId: 'alpha',
            organizationId: null,
            cloudAgentSessionScopeId: null,
          });
          const replacement = new WebSocketPair();
          state.acceptWebSocket(replacement[1], ['web']);
          replacement[1].serializeAttachment({
            role: 'web',
            connectionId: 'replacement',
            subscribedSessions: [],
            kiloUserId,
          });
          replacement[0].accept();
          const replay = Promise.withResolvers<unknown>();
          const next = Promise.withResolvers<string>();
          replacement[0].addEventListener('message', event => {
            const payload = JSON.parse(String(event.data));
            if (payload.event === 'permission.asked') replay.resolve(payload.data);
            if (payload.event === 'message.updated') next.resolve(payload.data.id);
          });
          try {
            await relay.webSocketMessage(
              replacement[1],
              JSON.stringify({ type: 'subscribe', sessionId: 'alpha' })
            );
            const approval = await replay.promise;
            await emit('alpha', 'next');
            return { approval, next: await next.promise };
          } finally {
            await closeRelaySockets(relay, replacement);
          }
        },
        received,
        done: done.promise,
        close: close.promise,
      });
    } finally {
      await closeRelaySockets(relay, cli, web);
      Object.assign(relay['env'], previous);
    }
  });
}

it('batches distinct relay IDs, keeps arrival order, and rechecks previously live IDs in the next batch', async () => {
  await withRelayFixture(true, async ({ emit, received, done }) => {
    await Promise.all([emit('alpha', 'a1'), emit('beta', 'b1'), emit('alpha', 'a2')]);
    expect(fence.mock.calls.map(([, , ids]) => ids)).toEqual([['alpha', 'beta']]);
    fence.mockImplementationOnce(async (_db, _owner, _ids, send) => send(new Set(['alpha'])));
    await Promise.all([
      emit('alpha', 'blocked'),
      emit('child', 'blocked-via-parent', 'alpha'),
      emit('beta', 'done'),
    ]);
    await done;
    expect(received).toEqual(['a1', 'b1', 'a2', 'done']);
    expect(fence.mock.calls.map(([, , ids]) => ids)).toEqual([
      ['alpha', 'beta'],
      ['alpha', 'child', 'beta'],
    ]);
  });
});

it('requests viewer resync when the retirement lookup fails', async () => {
  fence.mockRejectedValueOnce(new Error('ledger offline'));
  await withRelayFixture(true, async ({ emit, received, close }) => {
    await emit('alpha', 'not-delivered');
    expect(await close).toBe(1012);
    expect(received).toEqual([]);
  });
});

it('replays an oversized pending approval as a non-actionable notice without disconnecting again', async () => {
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fence.mockImplementationOnce(async (_db, _owner, _ids, send) => {
    held.resolve();
    await release.promise;
    send(new Set());
  });
  await withRelayFixture(true, async ({ emit, received, close, replayApproval }) => {
    const scope = 'é'.repeat(1024 * 1024);
    const first = emit('alpha', 'approval', undefined, 'permission.asked', scope);
    await Promise.race([
      held.promise,
      first.then(() => {
        throw new Error('Expected held first batch');
      }),
    ]);
    try {
      const overflow = Array.from({ length: 65 }, (_, i) => emit('beta', `frame-${i}`));
      await Promise.all(overflow);
      expect(await close).toBe(1012);
    } finally {
      release.resolve();
      await first;
    }
    expect(received).toEqual([]);
    const replayed = await replayApproval(scope);
    expect(replayed).toEqual({ approval: { id: 'approval' }, next: 'next' });
  });
});

it('requests viewer resync when a socket send fails', async () => {
  await withRelayFixture(true, async ({ emit, viewer, received, close }) => {
    const socket = vi.spyOn(viewer, 'send').mockImplementationOnce(() => {
      throw new Error('send failed');
    });
    try {
      await emit('alpha', 'undelivered');
      expect(await close).toBe(1012);
      expect(received).toEqual([]);
    } finally {
      socket.mockRestore();
    }
  });
});

it('fits a large ASCII frame and accounts for the actual UTF-8 size of the batch', async () => {
  await withRelayFixture(true, async ({ emit, received, done }) => {
    await Promise.all([
      emit('alpha', 'first', undefined, 'message.updated', 'x'.repeat(750 * 1024)),
      emit('alpha', 'done', undefined, 'message.updated', 'é'.repeat(512 * 1024)),
    ]);
    await done;
    expect(received).toEqual(['first', 'done']);
  });
});

it('relays bounded question and transcript notices without disconnecting', async () => {
  await withRelayFixture(true, async ({ emit, received, done }) => {
    const oversized = 'é'.repeat(1024 * 1024);
    await emit('alpha', 'question', undefined, 'question.asked', oversized);
    await emit('alpha', 'part', undefined, 'message.part.updated', oversized);
    await emit('alpha', 'done');
    await done;
    expect(received).toEqual(['question', 'session.transcript.invalidate', 'done']);
  });
});

it('does not consult the retirement ledger for live relay when scoped deletion is off', async () => {
  retirement.mockResolvedValue(true);
  fence.mockRejectedValueOnce(new Error('ledger offline'));
  await withRelayFixture(false, async ({ emit, received, done }) => {
    await emit('alpha', 'done');
    await done;
    expect(received).toEqual(['done']);
    expect(fence).not.toHaveBeenCalled();
  });
});
