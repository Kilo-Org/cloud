import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ChatEventPollResult,
  ChatFeedCursor,
} from '../../src/control-plane/session/chat-event-feed.js';
import { createSessionEventQueries } from '../../src/control-plane/session/event-queries.js';
import type { SessionMessage } from '../../src/control-plane/session/messages.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import { encodeToolRef } from '../../src/control-plane/session/turn-digest.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { generateSandboxId } from '../../src/sandbox-id.js';
import type {
  ControlPlaneEvent,
  ControlPlanePromptPayload,
} from '../../src/shared/control-plane-protocol.js';
import { FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN } from './helpers/fake-credentials.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';

const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;

type Stub = DurableObjectStub<SandboxSessionV2>;

const kiloId = () => `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;

async function setup() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const stub = sessions.getByName(sessionId);
  const peer = new FakeSandboxPeer();
  await runInDurableObject(stub, instance => {
    instance.env.CLOUD_AGENT_REPORT_QUEUE = { send: async () => {} } as never;
    instance.env.CALLBACK_QUEUE = { send: async () => {} } as never;
  });
  const kiloSessionId = kiloId();
  const registered = await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId, userId: 'user-1', createdOnPlatform: 'sandbox-v1' },
      auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
      agent: { mode: 'code', model: 'test/model' },
      workspace: {
        sandboxId: await generateSandboxId(sessionId),
        sandboxProvider: 'cloudflare-containers',
      },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare-containers' },
  });
  expect(registered).toEqual({ success: true });
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  return { stub, peer, sessionId, kiloSessionId };
}

/** The pages are read in the DO, where the RPC result keeps its type. */
function poll(stub: Stub, cursor: ChatFeedCursor | null, waitMs = 0) {
  return runInDurableObject(stub, instance =>
    instance.pollChatEvents({ cursor, waitMs, limit: 100 })
  );
}

function page(result: ChatEventPollResult) {
  if (result.type !== 'page') throw new Error('Expected a page');
  return result;
}

function nativeMessage(
  kiloSessionId: string,
  message: Record<string, unknown>,
  parentID?: string
): ControlPlaneEvent {
  return {
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: {
        version: 'v2',
        session: {
          id: kiloSessionId,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 2 },
        },
      },
      message,
      ...(parentID === undefined ? {} : { parentID }),
    },
  };
}

const user = (kiloSessionId: string, id: string, text: string, created: number) =>
  nativeMessage(kiloSessionId, { id, type: 'user', time: { created }, text });

const assistant = (
  kiloSessionId: string,
  id: string,
  parentID: string,
  created: number,
  content: unknown[],
  completed?: number
) =>
  nativeMessage(
    kiloSessionId,
    {
      id,
      type: 'assistant',
      time: { created, ...(completed === undefined ? {} : { completed }) },
      content,
    },
    parentID
  );

const bash = (id: string, status: 'running' | 'completed', output: string) => ({
  type: 'tool',
  id,
  name: 'bash',
  state: { status, input: { command: 'make' }, content: [{ type: 'text', text: output }] },
});

const textDelta = (kiloSessionId: string, assistantMessageID: string, delta: string) =>
  ({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: `evt_${crypto.randomUUID()}`,
        type: 'session.text.delta',
        data: { sessionID: kiloSessionId, assistantMessageID, ordinal: 0, delta },
      },
    },
  }) satisfies ControlPlaneEvent;

function controlMessage(
  messageId: string,
  state: SessionMessage['state'],
  extra: Partial<SessionMessage> = {}
): SessionMessage {
  const intent: ControlPlanePromptPayload = {
    messageId,
    turn: { type: 'prompt', prompt: `prompt ${messageId}` },
    agent: { mode: 'code', model: 'test/model' },
  };
  return {
    messageId,
    intent,
    state,
    createdAt: 1,
    acceptedAt: 1,
    settledAt: null,
    reason: null,
    ...extra,
  };
}

async function useMessages(stub: Stub, messages: SessionMessage[]) {
  await runInDurableObject(stub, instance => {
    (instance as unknown as { messages: SessionMessage[] }).messages = messages;
  });
}

function peerCalls(peer: FakeSandboxPeer) {
  return {
    prepare: peer.prepareCalls.length,
    deliver: peer.deliverCalls.length,
    status: peer.statusCalls.length,
    fetch: peer.fetchCalls.length,
    abort: peer.abortCalls.length,
  };
}

afterEach(async () => {
  await reset();
});

describe('the chat event feed', () => {
  it('returns stored rows with streamed text flushed, then resumes after the cursor', async () => {
    const { stub, kiloSessionId } = await setup();
    await stub.onEvents({
      events: [
        user(kiloSessionId, 'msg_u1', 'build it', 10),
        assistant(kiloSessionId, 'msg_a1', 'msg_u1', 11, []),
        textDelta(kiloSessionId, 'msg_a1', 'streamed '),
        textDelta(kiloSessionId, 'msg_a1', 'text'),
      ],
    });
    const first = page(await poll(stub, null));
    const answer = first.items.find(item => item.entityId === 'message/msg_a1');
    expect(answer?.data).toMatchObject({
      properties: { message: { content: [{ type: 'text', text: 'streamed text' }] } },
    });
    expect(first.cursorExpired).toBe(false);

    const empty = page(await poll(stub, first.cursor));
    expect(empty.items).toEqual([]);
    expect(empty.cursor).toEqual(first.cursor);
  });

  it('wakes a waiting poll for a stored event and for a cloud status change', async () => {
    const { stub, kiloSessionId } = await setup();
    const start = page(await poll(stub, null)).cursor;
    const waiting = poll(stub, start, 20_000);
    await stub.onEvents({ events: [user(kiloSessionId, 'msg_u1', 'hi', 10)] });
    const woken = page(await waiting);
    expect(woken.items.map(item => item.entityId)).toEqual(['message/msg_u1']);

    const statusWait = poll(stub, woken.cursor, 20_000);
    await runInDurableObject(stub, instance => {
      (instance as unknown as { emitCloudStatus(status: unknown): void }).emitCloudStatus({
        type: 'ready',
      });
    });
    const status = page(await statusWait);
    expect(status.items).toMatchObject([
      { entityId: 'cloud-status', type: 'cloud.status', data: { cloudStatus: { type: 'ready' } } },
    ]);
  });

  it('never prepares, delivers to or reads the sandbox', async () => {
    const { stub, peer, kiloSessionId } = await setup();
    await stub.onEvents({
      events: [
        user(kiloSessionId, 'msg_u1', 'hi', 10),
        assistant(kiloSessionId, 'msg_a1', 'msg_u1', 11, [bash('call_1', 'completed', 'ok')], 12),
      ],
    });
    await useMessages(stub, [controlMessage('msg_u1', 'completed')]);
    const before = peerCalls(peer);
    const waiting = poll(stub, page(await poll(stub, null)).cursor, 300);
    await runInDurableObject(stub, async instance => {
      await instance.readTurnDigest({ messageId: 'msg_u1', max: 6000 });
      await instance.readToolRef(encodeToolRef('msg_a1', 'call_1'));
    });
    await waiting;
    expect(peerCalls(peer)).toEqual(before);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeNull();
  });

  it('expires a cursor behind pruned rows or from before a storage wipe', async () => {
    const { stub, sessionId, kiloSessionId } = await setup();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      for (let index = 0; index < 3; index += 1) {
        queries.insert({
          executionId: '',
          sessionId,
          streamEventType: 'output',
          payload: JSON.stringify({ index }),
          timestamp: index,
        });
      }
    });
    const before = page(await poll(stub, null));
    const stale = { ...before.cursor, mutationCursor: 1 };
    await runInDurableObject(stub, (_instance, state) => {
      createSessionEventQueries(drizzle(state.storage), state.storage).pruneBeyondRetention(1, 10);
    });
    const pruned = page(await poll(stub, stale));
    expect(pruned.cursorExpired).toBe(true);
    expect(pruned.items).toHaveLength(1);

    await runInDurableObject(stub, async instance => {
      await (
        instance as unknown as { resetSessionStorageByDeleteAll(): Promise<void> }
      ).resetSessionStorageByDeleteAll();
    });
    await expect(poll(stub, before.cursor)).resolves.toEqual({ type: 'not-found' });
    await stub.registerSessionFromMetadata({
      metadata: parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId, userId: 'user-1', createdOnPlatform: 'sandbox-v1' },
        auth: { kiloSessionId, kilocodeToken: FAKE_RUNTIME_AUTHORIZED_KILO_TOKEN },
        agent: { mode: 'code', model: 'test/model' },
        workspace: {
          sandboxId: await generateSandboxId(sessionId),
          sandboxProvider: 'cloudflare-containers',
        },
        lifecycle: { version: 2, timestamp: 2 },
      }),
      sandboxSelection: { provider: 'cloudflare-containers' },
    });
    const restarted = page(await poll(stub, before.cursor));
    expect(restarted.cursorExpired).toBe(true);
    expect(restarted.cursor.epoch).not.toBe(before.cursor.epoch);
  });

  it('fails a wait in flight when the object is evicted, and answers the retry', async () => {
    const { stub, kiloSessionId } = await setup();
    const cursor = page(await poll(stub, null)).cursor;
    const rpc = stub as unknown as {
      pollChatEvents(input: unknown): Promise<ChatEventPollResult>;
    };
    const pollRpc = (input: unknown) => rpc.pollChatEvents(input);
    const waiting = pollRpc({ cursor, waitMs: 20_000, limit: 100 });
    // Let the call reach its wait before the eviction.
    await new Promise(resolve => setTimeout(resolve, 50));
    await evictAllDurableObjects();
    await expect(waiting).rejects.toThrow();
    await stub.onEvents({ events: [user(kiloSessionId, 'msg_u1', 'hi', 10)] });
    const retried = page(await pollRpc({ cursor, waitMs: 0, limit: 100 }));
    expect(retried.items.map(item => item.entityId)).toEqual(['message/msg_u1']);
  });

  it('reports a chat deleted during a wait as not found', async () => {
    const { stub } = await setup();
    const cursor = page(await poll(stub, null)).cursor;
    const waiting = poll(stub, cursor, 20_000);
    await runInDurableObject(stub, async instance => {
      await (
        instance as unknown as { resetSessionStorageByDeleteAll(): Promise<void> }
      ).resetSessionStorageByDeleteAll();
    });
    await expect(waiting).resolves.toEqual({ type: 'not-found' });
  });
});

describe('turn digests and tool refs', () => {
  it('digests each turn up to the next message, including answers after a mid-turn message', async () => {
    const { stub, kiloSessionId } = await setup();
    await stub.onEvents({
      events: [
        user(kiloSessionId, 'msg_u1', 'fix the build', 10),
        assistant(kiloSessionId, 'msg_a1', 'msg_u1', 11, [
          { type: 'text', text: 'running make' },
          bash('call_1', 'completed', 'build ok'),
        ]),
        user(kiloSessionId, 'msg_s1', 'also run tests', 12),
        assistant(kiloSessionId, 'msg_a2', 'msg_s1', 13, [{ type: 'text', text: 'tests pass' }]),
        user(kiloSessionId, 'msg_u2', 'now deploy notes', 20),
        assistant(kiloSessionId, 'msg_a3', 'msg_u2', 21, [{ type: 'text', text: 'notes written' }]),
      ],
    });
    await useMessages(stub, [
      controlMessage('msg_u1', 'completed'),
      controlMessage('msg_u2', 'failed', { reason: 'interrupted' }),
    ]);
    const first = await runInDurableObject(stub, instance =>
      instance.readTurnDigest({ messageId: 'msg_u1', max: 6000 })
    );
    expect(first).toEqual({
      type: 'found',
      truncated: false,
      text: [
        'user: fix the build',
        'agent: running make',
        'tool bash {"command":"make"}',
        '  output: build ok',
        'agent: tests pass',
      ].join('\n'),
    });
    const second = await runInDurableObject(stub, instance =>
      instance.readTurnDigest({ messageId: 'msg_u2', max: 6000 })
    );
    expect(second).toMatchObject({
      text: 'user: now deploy notes\nagent: notes written\nfailed: interrupted',
    });
    await expect(
      runInDurableObject(stub, instance =>
        instance.readTurnDigest({ messageId: 'msg_missing', max: 6000 })
      )
    ).resolves.toEqual({ type: 'not-found' });
  });

  it('digests an earlier batch message through its settled answer', async () => {
    const { stub, kiloSessionId } = await setup();
    await stub.onEvents({
      events: [
        user(kiloSessionId, 'msg_u3', 'first', 30),
        user(kiloSessionId, 'msg_u4', 'second', 31),
        assistant(kiloSessionId, 'msg_a4', 'msg_u4', 32, [{ type: 'text', text: 'both done' }]),
      ],
    });
    await useMessages(stub, [
      controlMessage('msg_u3', 'completed', {
        settlement: { assistantMessageId: 'msg_a4' } as SessionMessage['settlement'],
      }),
      controlMessage('msg_u4', 'completed'),
    ]);
    const digest = await runInDurableObject(stub, instance =>
      instance.readTurnDigest({ messageId: 'msg_u3', max: 6000 })
    );
    expect(digest).toMatchObject({
      text: 'user: first\nagent: both done\nnote: answered together with a later message',
    });
  });

  it('reads a full tool output by ref, and refuses refs outside the root chat', async () => {
    const { stub, sessionId, kiloSessionId } = await setup();
    const long = 'line\n'.repeat(1000);
    const child = kiloId();
    await stub.onEvents({
      events: [
        user(kiloSessionId, 'msg_u1', 'go', 10),
        assistant(
          kiloSessionId,
          'msg_a1',
          'msg_u1',
          11,
          [bash('call_1', 'completed', long), bash('call_2', 'running', '')],
          12
        ),
        assistant(child, 'msg_c1', 'msg_x', 13, [bash('call_c', 'completed', 'child secret')]),
      ],
    });
    const read = (ref: string) => runInDurableObject(stub, instance => instance.readToolRef(ref));
    await expect(read(encodeToolRef('msg_a1', 'call_1'))).resolves.toMatchObject({
      kind: 'found',
      content: long,
      truncated: false,
      totalBytes: long.length,
    });
    await expect(read(encodeToolRef('msg_a1', 'call_2'))).resolves.toMatchObject({
      kind: 'found',
      unavailableReason: 'not_stored',
    });
    await expect(read(encodeToolRef('msg_c1', 'call_c'))).resolves.toEqual({ kind: 'not_found' });
    await expect(read(encodeToolRef('msg_a1', 'call_missing'))).resolves.toEqual({
      kind: 'not_found',
    });
    await expect(read('not-a-ref')).resolves.toEqual({ kind: 'not_found' });

    // Another chat of the same owner cannot read this chat's tool output.
    const other = await setup();
    await expect(
      runInDurableObject(other.stub, instance =>
        instance.readToolRef(encodeToolRef('msg_a1', 'call_1'))
      )
    ).resolves.toEqual({ kind: 'not_found' });
    expect(other.sessionId).not.toBe(sessionId);
  });
});

describe('the chat event feed across pruned ranges', () => {
  it('pages durable rows below the pruning watermark with limit 1', async () => {
    const { stub, sessionId } = await setup();
    await runInDurableObject(stub, instance => {
      const queries = (
        instance as unknown as {
          eventQueries: {
            upsert: (input: {
              executionId: string;
              sessionId: string;
              streamEventType: string;
              payload: string;
              timestamp: number;
              entityId: string;
            }) => number | null;
            pruneBeyondRetention: (keep: number, batch: number) => unknown;
          };
        }
      ).eventQueries;
      const row = (entityId: string) =>
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'kilocode',
          payload: '{}',
          timestamp: 1,
          entityId,
        });
      row('message/m1');
      row('worktree-changes/w1');
      row('worktree-changes/w2');
      row('message/m2');
      queries.pruneBeyondRetention(1, 100);
    });

    const ids: Array<string | null> = [];
    let cursor: ChatFeedCursor | null = null;
    for (let page = 0; page < 5; page += 1) {
      const result = await runInDurableObject(stub, instance =>
        instance.pollChatEvents({ cursor, waitMs: 0, limit: 1 })
      );
      if (result.type !== 'page') throw new Error('expected a page');
      expect(result.cursorExpired).toBe(false);
      ids.push(...result.items.map(item => item.entityId));
      cursor = result.cursor;
      if (result.items.length === 0) break;
    }
    expect(ids).toEqual(['message/m1', 'worktree-changes/w2', 'message/m2']);
  });
});
