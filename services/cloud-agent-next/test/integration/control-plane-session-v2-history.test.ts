import { env, evictAllDurableObjects, reset, runInDurableObject } from 'cloudflare:test';
import { asc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { drizzle as drizzlePg } from 'drizzle-orm/pg-proxy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { kiloSdkPartSchema } from '@kilocode/session-ingest-contracts';
import { cloudSessionMessagesPageSchema } from '../../../../packages/cloud-agent-sdk/src/schemas.js';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import {
  createSessionEventQueries,
  type SessionEventQueries,
} from '../../src/control-plane/session/event-queries.js';
import {
  MAX_SESSION_PAGE_BYTES,
  MAX_SESSION_PREVIEW_PAGE_BYTES,
  encodeCursor,
  readSessionMessagesPage,
} from '../../src/control-plane/session/history.js';
import {
  HISTORY_HYDRATION_WAIT_MS,
  hydrateSessionHistory,
  markHistoryHydrated,
  readHistoryHydration,
} from '../../src/control-plane/session/history-hydration.js';
import {
  persistSessionEvent,
  readNativeEventPayload,
} from '../../src/control-plane/session/native-events.js';
import {
  controlPlaneMessages,
  eventMutationCursor,
  events,
  historyImport,
} from '../../src/control-plane/session/sqlite-schema.js';
import { createPartTextBuffer } from '../../src/control-plane/session/part-text-buffer.js';
import { parseSessionMetadata } from '../../src/persistence/session-metadata.js';
import { sessionDoName } from '../../src/session-identity.js';
import type { SessionIngestBinding } from '../../src/session-ingest-binding.js';
import { FakeSandboxPeer } from './helpers/fake-sandbox-peer.js';
import { seedRegistration } from './helpers/seed-registration.js';
import { readSessionDO } from '../../src/session/session-read-rpc.js';
import { createDOReplayBudget } from '../../src/utils/do-replay-budget.js';

const USER_ID = 'history-user';
const sessions = (env as unknown as { SANDBOX_SESSION: DurableObjectNamespace<SandboxSessionV2> })
  .SANDBOX_SESSION;
const nativeId = () => `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`;

const { getPgDb } = vi.hoisted(() => ({ getPgDb: vi.fn() }));
vi.mock('../../src/db/pg.js', () => ({ getPgDb }));

/** Answers the scoped recursive lineage check; other Postgres reads answer nothing. */
function mockHistoryPostgres(rows: unknown[][] = [[null, false, false]]) {
  getPgDb.mockReturnValue(
    drizzlePg(async (sql: string) => ({
      rows: sql.includes('WITH RECURSIVE') ? rows : [],
    }))
  );
}

beforeEach(() => {
  mockHistoryPostgres();
});

async function fixture() {
  const sessionId = `workspace_${crypto.randomUUID()}`;
  const kiloSessionId = nativeId();
  const sandboxId = `ses-${crypto.randomUUID().replaceAll('-', '')}`;
  const stub = sessions.getByName(sessionDoName(USER_ID, sessionId));
  const peer = new FakeSandboxPeer();
  await stub.registerSessionFromMetadata({
    metadata: parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
      auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
      agent: { mode: 'code', model: 'test/model' },
      workspace: { sandboxId, branchName: 'kilo/history' },
      lifecycle: { version: 1, timestamp: 1 },
    }),
    sandboxSelection: { provider: 'cloudflare' },
  });
  await seedRegistration(stub, {
    sandboxId,
    spec: {
      sessionId,
      kiloSessionId,
      directory: `/workspace/${sessionId}`,
      attemptId: `${sessionId}-requested`,
    },
    credentials: {
      userId: USER_ID,
      kiloSessionId,
      kiloToken: 'test-kilo-token',
      scopeId: sessionId,
    },
  });
  await runInDurableObject(stub, (_instance, state) => {
    markHistoryHydrated(state.storage);
  });
  await runInDurableObject(stub, instance => {
    instance.sandboxPeerFor = () => peer;
  });
  return { stub, sessionId, kiloSessionId, peer };
}

function message(sessionID: string, id: string, created: number) {
  return {
    id,
    sessionID,
    role: 'user' as const,
    time: { created },
    agent: 'code',
    model: { providerID: 'kilo', modelID: 'test/model' },
  };
}

function part(sessionID: string, messageID: string, id: string, text = 'history text') {
  return { id, sessionID, messageID, type: 'text', text };
}

function bufferFor(queries: SessionEventQueries) {
  return createPartTextBuffer({
    queries,
    onFlushError: error => {
      throw error;
    },
  });
}

/** History and session reads must stay on an indexed `entity_id` range. */
async function expectIndexedEventReads(stub: DurableObjectStub<SandboxSessionV2>) {
  await runInDurableObject(stub, async (instance, state) => {
    const exec = state.storage.sql.exec.bind(state.storage.sql);
    const reads = new Map<string, unknown[]>();
    state.storage.sql.exec = ((query: string, ...params: unknown[]) => {
      if (/^select/i.test(query) && query.includes('"events"')) reads.set(query, params);
      return exec(query, ...params);
    }) as typeof exec;
    try {
      await instance.getSessionMessagesPage();
      await instance.getSession();
    } finally {
      state.storage.sql.exec = exec;
    }
    const plans = [...reads].map(([query, params]) =>
      [...exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, ...params)]
        .map(row => row.detail)
        .join(' | ')
    );
    expect(
      plans.some(
        plan =>
          plan.includes('entity_id>? AND entity_id<?') ||
          plan.includes(
            'SEARCH events USING INDEX idx_events_preparation_attempt_mutation_cursor (stream_event_type=?)'
          )
      )
    ).toBe(true);
    // `stream_event_type` matches nearly every row, so its index is a full-table read.
    for (const plan of plans) {
      expect(plan).not.toContain('idx_events_type');
      expect(plan).not.toMatch(/SCAN events\b/);
    }
  });
}

async function publish(
  stub: DurableObjectStub<SandboxSessionV2>,
  type: string,
  properties: Record<string, unknown>
) {
  await stub.onEvents({ events: [{ type, properties }] });
}

function snapshot(id: string) {
  return {
    id,
    slug: 'history',
    projectID: 'project',
    directory: '/workspace/app',
    title: 'Hydrated history',
    version: '1',
    time: { created: 1, updated: 2 },
  };
}

afterEach(async () => {
  await reset();
});

describe('workspace DO history and mutation cursors', () => {
  it('keeps stored session parent lineage immutable and strips root and self parents', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const other = nativeId();
    await publish(stub, 'session.created', {
      info: { ...snapshot(child), parentID: kiloSessionId },
    });
    await publish(stub, 'session.updated', { info: { ...snapshot(child), parentID: other } });
    expect((await stub.getSessionMessagesPage({ kiloSessionId: child }))?.info).toMatchObject({
      id: child,
      parentID: kiloSessionId,
    });

    const settled = nativeId();
    await publish(stub, 'session.updated', { info: snapshot(settled) });
    await publish(stub, 'session.updated', {
      info: { ...snapshot(settled), parentID: kiloSessionId },
    });
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, settled)).toBe(false);

    await publish(stub, 'session.updated', {
      info: { ...snapshot(kiloSessionId), parentID: other },
    });
    const selfParent = nativeId();
    await publish(stub, 'session.created', {
      info: { ...snapshot(selfParent), parentID: selfParent },
    });
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      for (const id of [kiloSessionId, selfParent]) {
        const row = queries.findByEntityId(`session/${id}`);
        expect(row).not.toBeNull();
        expect(readNativeEventPayload(row?.payload ?? '')?.properties.info).not.toHaveProperty(
          'parentID'
        );
      }
    });
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, selfParent)).toBe(false);
  });

  it('fills a missing stored parent from a live session creation', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const child = nativeId();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const stored = persistSessionEvent({
        sessionId,
        queries,
        partText: bufferFor(queries),
        rootKiloSessionId: kiloSessionId,
        seed: true,
        event: { type: 'session.updated', properties: { info: snapshot(child) } },
      });
      expect(stored).not.toBeNull();
      expect(
        readNativeEventPayload(queries.findByEntityId(`session/${child}`)?.payload ?? '')
          ?.properties.info
      ).not.toHaveProperty('parentID');
    });
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, child)).toBe(false);
    await publish(stub, 'session.created', {
      info: { ...snapshot(child), parentID: kiloSessionId },
    });
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, child)).toBe(true);
    expect((await stub.getSessionMessagesPage({ kiloSessionId: child }))?.info).toMatchObject({
      id: child,
      parentID: kiloSessionId,
    });
  });

  it('keeps live session parent lineage consistent with the stored event', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const other = nativeId();
    await publish(stub, 'session.created', {
      info: { ...snapshot(child), parentID: kiloSessionId },
    });
    await runInDurableObject(stub, async instance => {
      const broadcast = vi.spyOn(instance, 'broadcast');
      await instance.onEvents({
        events: [
          {
            type: 'session.updated',
            properties: { info: { ...snapshot(child), parentID: other } },
          },
          {
            type: 'session.updated',
            properties: { info: { ...snapshot(kiloSessionId), parentID: other } },
          },
        ],
      });
      const infos = broadcast.mock.calls.map(
        ([event]) => readNativeEventPayload(event.payload)?.properties.info
      );
      expect(infos[0]).toMatchObject({ id: child, parentID: kiloSessionId });
      expect(infos[1]).not.toHaveProperty('parentID');
    });
  });

  it('denies stored SQLite lineage that conflicts with a foreign Postgres row', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    await publish(stub, 'session.created', {
      info: { ...snapshot(child), parentID: kiloSessionId },
    });
    await publish(stub, 'message.updated', { info: message(child, 'msg_child', 1) });
    await publish(stub, 'message.part.updated', {
      part: {
        id: 'prt_child',
        sessionID: child,
        messageID: 'msg_child',
        type: 'tool',
        callID: 'call_child',
        tool: 'write',
        state: {
          status: 'completed',
          input: { filePath: '/repo/child.ts' },
          output: 'child output',
          title: 'child.ts',
          metadata: {},
        },
      },
    });
    const detailInput = {
      kiloSessionId: child,
      messageId: 'msg_child',
      partId: 'prt_child',
    };
    await runInDurableObject(stub, async instance => {
      const ensure = vi
        .spyOn(instance as never, 'ensureClientHistory')
        .mockResolvedValue(undefined);
      // The session exists in Postgres outside this session's scope, so spoofed SQLite lineage
      // must neither return the stored part nor hydrate the foreign session.
      mockHistoryPostgres([['ses_other_root', true, false]]);
      expect(await instance.getSessionMessagesPage({ kiloSessionId: child })).toBeNull();
      expect(await instance.getSessionToolPartDetail(detailInput)).toBeNull();
      expect(ensure).not.toHaveBeenCalled();

      // The same request returns the stored part when Postgres proves descendant ownership.
      mockHistoryPostgres([[kiloSessionId, true, true]]);
      expect(await instance.getSessionToolPartDetail(detailInput)).toMatchObject({
        kind: 'found',
        source: { version: 'v1' },
        part: { id: 'prt_child', messageID: 'msg_child', sessionID: child, type: 'tool' },
      });
      expect(ensure).toHaveBeenCalledWith(child);
    });
  });

  it('hydrates a non-root session only when Postgres proves descendant ownership', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    await publish(stub, 'session.created', {
      info: { ...snapshot(child), parentID: kiloSessionId },
    });
    await runInDurableObject(stub, async instance => {
      const ensure = vi
        .spyOn(instance as never, 'ensureClientHistory')
        .mockResolvedValue(undefined);
      expect(await instance.getSessionMessagesPage({ kiloSessionId: child })).not.toBeNull();
      expect(ensure).not.toHaveBeenCalled();

      mockHistoryPostgres([[kiloSessionId, true, true]]);
      expect(await instance.getSessionMessagesPage({ kiloSessionId: child })).not.toBeNull();
      expect(ensure).toHaveBeenCalledWith(child);
    });
  });

  it('authorizes upload descendants only through the registered root and stored ancestry', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const grandchild = nativeId();
    const unrelated = nativeId();
    for (const [id, parentID] of [
      [child, kiloSessionId],
      [grandchild, child],
      [unrelated, nativeId()],
    ]) {
      await publish(stub, 'session.created', { info: { ...snapshot(id), parentID } });
    }
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, child)).toBe(true);
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, grandchild)).toBe(true);
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, unrelated)).toBe(false);
    expect(await stub.hasSessionSyncDescendant(nativeId(), child)).toBe(false);
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, nativeId())).toBe(false);
    // A non-finite budget is no wait: its timer deadline would never be reached.
    expect(await stub.hasSessionSyncDescendant(kiloSessionId, nativeId(), Number.NaN)).toBe(false);
    expect(
      await stub.hasSessionSyncDescendant(kiloSessionId, nativeId(), Number.POSITIVE_INFINITY)
    ).toBe(false);
  });
  it('sanitizes native turn-close errors in durable storage and the public stream', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const event = persistSessionEvent({
        sessionId,
        queries,
        partText: bufferFor(queries),
        event: {
          type: 'session.turn.close',
          properties: {
            sessionID: kiloSessionId,
            reason: 'error',
            error: { name: 'UnknownError', data: { message: 'private-provider-body' } },
          },
        },
      });
      expect(event?.payload).not.toContain('private-provider');
      expect(event?.payload).toContain('Assistant request failed');
      expect(JSON.stringify(queries.findByFilters({}))).not.toContain('private-provider');
    });
  });

  it('keeps session polls and history pages on indexed entity ranges', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', {
      info: { ...message(kiloSessionId, 'msg_plan', 1), role: 'assistant', cost: 1 },
    });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_plan', 'prt_plan'),
    });
    await expectIndexedEventReads(stub);
  });

  it.each(['getSessionMetadataSummary', 'getSession', 'getMessageResult'] as const)(
    'replays %s after a committed flush without rewriting the text row',
    async method => {
      const { stub, sessionId, kiloSessionId } = await fixture();
      const messageId = 'msg_prompt';
      const answerId = 'msg_answer';
      const partId = 'prt_answer';
      await runInDurableObject(stub, (_instance, state) => {
        drizzle(state.storage)
          .insert(controlPlaneMessages)
          .values({
            message_id: messageId,
            intent: JSON.stringify({
              messageId,
              turn: { type: 'prompt', prompt: 'Example prompt' },
              agent: { mode: 'code', model: 'test/model' },
            }),
            state: 'completed',
            created_at: 1,
            accepted_at: 2,
            settled_at: 3,
            settlement: JSON.stringify({ assistantMessageId: answerId }),
          })
          .run();
      });
      await evictAllDurableObjects();
      await publish(stub, 'message.updated', {
        info: { ...message(kiloSessionId, answerId, 1), role: 'assistant' },
      });
      await publish(stub, 'message.part.updated', {
        part: part(kiloSessionId, answerId, partId, 'Stored'),
      });
      await publish(stub, 'message.part.delta', {
        sessionID: kiloSessionId,
        messageID: answerId,
        partID: partId,
        field: 'text',
        delta: ' and streamed',
      });
      const readStored = () =>
        runInDurableObject(stub, instance => ({
          cursor: instance.eventQueries.getUpdateCursor(),
          text: instance.eventQueries.getAssistantAnswerByMessageId(sessionId, answerId)?.text,
        }));
      const before = await readStored();
      expect(before.text).toBe('Stored');
      const committed = { cursor: before.cursor + 1, text: 'Stored and streamed' };
      const attempts = [];
      const replies = [];
      const result = await readSessionDO(
        { SANDBOX_SESSION: sessions },
        USER_ID,
        sessionId,
        method,
        async fresh => {
          attempts.push(fresh);
          const rpc =
            method === 'getMessageResult'
              ? fresh.getMessageResult(messageId)
              : method === 'getSession'
                ? fresh.getSession()
                : fresh.getSessionMetadataSummary();
          const reply = await rpc;
          replies.push(reply);
          if (replies.length === 1) {
            expect(await readStored()).toEqual(committed);
            throw new Error('Durable Object reset because its code was updated.');
          }
          return reply;
        },
        createDOReplayBudget()
      );
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).not.toBe(attempts[1]);
      expect(result).toEqual(replies[0]);
      expect(await readStored()).toEqual(committed);
    }
  );

  it('carries the stream rows on the first history page only', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const now = Date.now();
    await runInDurableObject(stub, async (instance, state) => {
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values({
          message_id: 'msg_failed',
          intent: JSON.stringify({
            messageId: 'msg_failed',
            turn: { type: 'prompt', prompt: 'Fix the build' },
            agent: { mode: 'code', model: 'test/model' },
          }),
          state: 'failed',
          created_at: now,
          accepted_at: null,
          settled_at: now,
          reason: 'workspace_setup_failed',
        })
        .run();
      const recorder = instance['preparationRecorder']('attempt_failed', 'msg_failed');
      recorder.onProgress('workspace_setup', 'Preparing environment');
      recorder.finalize({ status: 'failed', safeError: 'Workspace setup failed' });
    });
    // Messages are read once per instance, so the seed needs a fresh read.
    await evictAllDurableObjects();

    const first = await stub.getSessionMessagesPage();
    expect(first).toMatchObject({
      preparationAttempts: [expect.objectContaining({ id: 'attempt_failed', status: 'failed' })],
      queuedMessages: [
        expect.objectContaining({
          messageId: 'msg_failed',
          content: 'Fix the build',
          terminalFailure: expect.objectContaining({
            status: 'failed',
            delivery: 'queued',
            reason: 'workspace_setup_failed',
          }),
        }),
      ],
    });

    const older = await stub.getSessionMessagesPage({
      cursor: encodeCursor({
        version: 1,
        sessionId,
        rootKiloSessionId: kiloSessionId,
        kiloSessionId,
        createdAt: 0,
        messageId: 'msg_oldest',
        rowId: 1,
      }),
    });
    expect(older).not.toHaveProperty('preparationAttempts');
    expect(older).not.toHaveProperty('queuedMessages');
  });

  it('reserves the appended stream rows from the page budget', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const reserved = 2 * 1024 * 1024;
    const [plain, shrunk] = await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      // Each stored info is ~200 KB, so the hard cap decides how many messages
      // fit and the reservation visibly drops the older ones.
      for (let index = 0; index < 30; index += 1) {
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'kilocode',
          entityId: `message/msg_reserved_${index}`,
          timestamp: index,
          payload: JSON.stringify({
            event: 'message.updated',
            type: 'message.updated',
            properties: {
              info: {
                ...message(kiloSessionId, `msg_reserved_${index}`, index),
                padding: 'x'.repeat(200_000),
              },
            },
          }),
        });
      }
      const input = {
        db,
        storage: state.storage,
        queries,
        sessionId,
        rootKiloSessionId: kiloSessionId,
        kiloSessionId,
        metadata: null,
      };
      return [
        readSessionMessagesPage(input),
        readSessionMessagesPage({ ...input, reservedBytes: reserved }),
      ];
    });
    expect(plain.messages.length).toBeGreaterThan(1);
    expect(shrunk.messages.length).toBeLessThan(plain.messages.length);
    expect(
      new TextEncoder().encode(JSON.stringify(shrunk)).byteLength + reserved
    ).toBeLessThanOrEqual(MAX_SESSION_PAGE_BYTES);
  });

  it('trims the appended stream rows to the newest rows under their own cap', async () => {
    const { stub, sessionId } = await fixture();
    const now = Date.now();
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values({
          message_id: 'msg_trimmed',
          intent: JSON.stringify({
            messageId: 'msg_trimmed',
            turn: { type: 'prompt', prompt: 'Keep the question' },
            agent: { mode: 'code', model: 'test/model' },
          }),
          state: 'failed',
          created_at: now,
          accepted_at: null,
          settled_at: now,
          reason: 'workspace_setup_failed',
        })
        .run();
    });
    await runInDurableObject(stub, instance => {
      const queries = instance['eventQueries'];
      for (let index = 0; index < 12; index += 1) {
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'preparing',
          entityId: `preparation/attempt/attempt_${index}`,
          timestamp: index,
          payload: JSON.stringify({
            action: 'attempt_snapshot',
            attempt: {
              id: `attempt_${index}`,
              triggerMessageId: `msg_${index}`,
              status: 'failed',
              startedAt: index,
              safeError: 'x'.repeat(40_000),
              revision: 1,
            },
          }),
        });
      }
    });
    // Messages are read once per instance, so the seed needs a fresh read.
    await evictAllDurableObjects();

    const rows = await runInDurableObject(stub, instance => instance['readSnapshotRows']());
    const kept = rows.preparationAttempts.map(attempt => attempt.id);
    expect(kept.length).toBeLessThan(12);
    expect(kept.at(-1)).toBe('attempt_11');
    expect(kept).toEqual(
      Array.from({ length: 12 }, (_, index) => `attempt_${index}`).slice(-kept.length)
    );
    expect(rows.queuedMessages.map(item => item.messageId)).toEqual(['msg_trimmed']);
    expect(rows.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(rows.bytes).toBeGreaterThan(0);
    // The queued turn survives whole: only preparation attempts give way.
    expect(rows.queuedMessages[0]?.content).toBe('Keep the question');
  });

  it('keeps the failed queued turn when preparation attempts would exhaust the row budget', async () => {
    const { stub, sessionId } = await fixture();
    const now = Date.now();
    const question = 'Why did preparation fail? '.repeat(200);
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .insert(controlPlaneMessages)
        .values({
          message_id: 'msg_question',
          intent: JSON.stringify({
            messageId: 'msg_question',
            turn: { type: 'prompt', prompt: question },
            agent: { mode: 'code', model: 'test/model' },
          }),
          state: 'failed',
          created_at: now,
          accepted_at: null,
          settled_at: now,
          reason: 'workspace_setup_failed',
        })
        .run();
    });
    await runInDurableObject(stub, instance => {
      const queries = instance['eventQueries'];
      for (const index of [0, 1]) {
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'preparing',
          entityId: `preparation/attempt/attempt_${index}`,
          timestamp: index,
          payload: JSON.stringify({
            action: 'attempt_snapshot',
            attempt: {
              id: `attempt_${index}`,
              triggerMessageId: 'msg_question',
              status: 'failed',
              startedAt: index,
              safeError: 'x'.repeat(130_000),
              revision: 1,
            },
          }),
        });
      }
    });
    // Messages are read once per instance, so the seed needs a fresh read.
    await evictAllDurableObjects();

    const rows = await runInDurableObject(stub, instance => instance['readSnapshotRows']());
    // The question alone is ~5 KB, so only the newest attempt still fits beside it.
    expect(rows.queuedMessages.map(item => item.messageId)).toEqual(['msg_question']);
    expect(rows.queuedMessages[0]?.content).toBe(question);
    expect(rows.preparationAttempts.map(attempt => attempt.id)).toEqual(['attempt_1']);
    expect(rows.bytes).toBeLessThanOrEqual(256 * 1024);
  });

  it('reserves the appended stream rows from a native v2 page budget', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const reserved = 2 * 1024 * 1024;
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    // Each native message is ~500 KB, so the hard cap decides how many fit and
    // the reservation visibly drops the older ones.
    for (let index = 0; index < 12; index += 1) {
      await publish(stub, 'conversation.message.updated', {
        sessionID: kiloSessionId,
        source,
        message: {
          id: `msg_v2_reserved_${index}`,
          type: 'user',
          time: { created: index + 1 },
          content: [],
          padding: 'x'.repeat(500_000),
        },
      });
    }
    const [plain, shrunk] = await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const input = {
        db,
        storage: state.storage,
        queries: createSessionEventQueries(db, state.storage),
        sessionId,
        rootKiloSessionId: kiloSessionId,
        kiloSessionId,
        metadata: null,
      };
      return [
        readSessionMessagesPage(input),
        readSessionMessagesPage({ ...input, reservedBytes: reserved }),
      ];
    });
    if (plain.source.version !== 'v2' || shrunk.source.version !== 'v2')
      throw new Error('Expected native v2 history pages');
    expect(plain.messages.length).toBeGreaterThan(1);
    expect(shrunk.messages.length).toBeGreaterThan(0);
    expect(shrunk.messages.length).toBeLessThan(plain.messages.length);
    expect(new TextEncoder().encode(JSON.stringify(plain)).byteLength).toBeLessThanOrEqual(
      MAX_SESSION_PAGE_BYTES
    );
    expect(
      new TextEncoder().encode(JSON.stringify(shrunk)).byteLength + reserved
    ).toBeLessThanOrEqual(MAX_SESSION_PAGE_BYTES);
  });

  it('keeps native v2 history pages on indexed entity ranges', async () => {
    const { stub, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    await publish(stub, 'conversation.message.updated', {
      sessionID: kiloSessionId,
      source,
      message: { id: 'msg_native_plan', type: 'user', time: { created: 1 }, content: [] },
    });
    expect((await stub.getSessionMessagesPage())?.source).toMatchObject({ version: 'v2' });
    await expectIndexedEventReads(stub);
  });

  it('uses the same assistant-only native cost total in history and session metadata', async () => {
    const { stub, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    for (const message of [
      { id: 'msg_user_cost', type: 'user', time: { created: 1 }, content: [], cost: 99 },
      { id: 'msg_assistant_cost', type: 'assistant', time: { created: 2 }, cost: 0.25 },
    ]) {
      await publish(stub, 'conversation.message.updated', {
        sessionID: kiloSessionId,
        source,
        message,
      });
    }
    expect((await stub.getSessionMessagesPage())?.totalCostMicrodollars).toBe(250_000);
    expect(await stub.getSession()).toMatchObject({ totalCostMicrodollars: 250_000 });
  });

  it('sanitizes native v2 failures in persisted history and live events', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const event = {
      type: 'conversation.message.updated',
      properties: {
        sessionID: kiloSessionId,
        source,
        message: {
          id: 'msg_native_error',
          type: 'assistant',
          time: { created: 1 },
          error: { type: 'api', message: 'private-provider-body', status: 429 },
        },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const live = persistSessionEvent({
        sessionId,
        event,
        queries,
        partText: bufferFor(queries),
      });
      expect(live).not.toBeNull();
      expect(live?.payload).not.toContain('private-provider');
      expect(live?.payload).toContain('Assistant request was rate limited');
    });
    const page = await stub.getSessionMessagesPage();
    expect(JSON.stringify(page)).not.toContain('private-provider');
    expect(page?.messages).toMatchObject([
      { message: { error: { message: 'Assistant request was rate limited', status: 429 } } },
    ]);
    expect(event.properties.message.error.message).toBe('private-provider-body');
  });

  it('keeps safe structured retry errors through production persistence and strict SDK parsing', async () => {
    const { stub, kiloSessionId } = await fixture();
    const messageId = `msg_${'a'.repeat(26)}`;
    const retryPart = {
      id: `prt_${'b'.repeat(26)}`,
      sessionID: kiloSessionId,
      messageID: messageId,
      type: 'retry',
      attempt: 2,
      time: { created: 2 },
      error: {
        name: 'APIError',
        data: {
          message: '429 private-provider-message',
          statusCode: 429,
          isRetryable: true,
          responseHeaders: { authorization: 'private-provider-header' },
          responseBody: 'private-provider-body',
          metadata: { request: 'private-provider-metadata' },
        },
      },
    };
    expect(kiloSdkPartSchema.safeParse(retryPart).success).toBe(true);
    await publish(stub, 'message.updated', { info: message(kiloSessionId, messageId, 1) });
    await publish(stub, 'message.part.updated', { part: retryPart });
    const page = cloudSessionMessagesPageSchema.parse(await stub.getSessionMessagesPage());
    expect(page?.omittedItemCount).toBe(0);
    expect(page?.messages[0]?.parts).toEqual([
      {
        ...retryPart,
        error: {
          name: 'APIError',
          data: {
            message: 'Assistant request was rate limited',
            statusCode: 429,
            isRetryable: true,
          },
        },
      },
    ]);
    expect(JSON.stringify(page)).not.toContain('private-provider');
    expect(retryPart.error.data.responseBody).toBe('private-provider-body');
  });

  it('stores native v2 messages, materializes text, and pages without a v1 transcript copy', async () => {
    const { stub, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    const user = { id: 'msg_v2_user', type: 'user', time: { created: 1 }, text: 'native prompt' };
    const assistant = {
      id: 'msg_v2_assistant',
      type: 'assistant',
      time: { created: 2 },
      cost: 0.25,
      content: [
        { type: 'reasoning', text: 'thinking', native: { signature: 'retain-for-replay' } },
        { type: 'text', text: '' },
      ],
    };
    for (const message of [user, assistant])
      await publish(stub, 'conversation.message.updated', {
        sessionID: kiloSessionId,
        source,
        message,
        parentID: user.id,
      });
    const before = await stub.getSessionMessagesPage();
    await publish(stub, 'conversation.event', {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_delta',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: assistant.id,
          ordinal: 0,
          delta: 'native answer',
        },
      },
    });
    const latest = await stub.getSessionMessagesPage({ limit: 1 });
    expect(latest).toMatchObject({
      source,
      messages: [
        {
          message: {
            ...assistant,
            content: [
              { type: 'reasoning', text: 'thinking', native: { signature: 'retain-for-replay' } },
              { type: 'text', text: 'native answer' },
            ],
          },
        },
      ],
      totalCostMicrodollars: 250_000,
    });
    expect(latest?.updateCursor).toBeGreaterThan(before?.updateCursor ?? 0);
    expect(await stub.getSession()).toMatchObject({ totalCostMicrodollars: 250_000 });
    expect(latest?.nextCursor).toBeTruthy();
    const older = await stub.getSessionMessagesPage({
      cursor: latest?.nextCursor ?? undefined,
      limit: 1,
    });
    expect(older).toMatchObject({ source, messages: [{ message: user }], nextCursor: null });
    await runInDurableObject(stub, (_instance, state) => {
      const stored = drizzle(state.storage).select().from(events).all();
      expect(
        stored
          .filter(row => row.entity_id?.startsWith('message/'))
          .map(row => JSON.parse(row.payload).event)
      ).toEqual(['conversation.message.updated', 'conversation.message.updated']);
      expect(stored.some(row => row.entity_id?.startsWith('part/'))).toBe(false);
    });
    // A completed database read can overtake old stream fragments.
    await publish(stub, 'conversation.message.updated', {
      sessionID: kiloSessionId,
      source,
      message: {
        ...assistant,
        time: { created: 2, completed: 3 },
        content: [{ type: 'text', text: 'final' }],
      },
    });
    await publish(stub, 'conversation.event', {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_late',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: assistant.id,
          ordinal: 0,
          delta: 'duplicate',
        },
      },
    });
    expect((await stub.getSessionMessagesPage({ limit: 1 }))?.messages).toMatchObject([
      { message: { content: [{ type: 'text', text: 'final' }] } },
    ]);
  });

  it('broadcasts deltas for an unknown message without a borrowed mutation cursor', async () => {
    const { stub, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async instance => {
      const broadcast = vi.spyOn(instance, 'broadcast');
      for (const delta of ['a', 'b'])
        await instance.onEvents({
          events: [
            {
              type: 'conversation.event',
              properties: {
                sessionID: kiloSessionId,
                source: { version: 'v2' },
                event: {
                  id: `evt_${delta}`,
                  type: 'session.text.delta',
                  data: {
                    sessionID: kiloSessionId,
                    assistantMessageID: 'msg_new',
                    ordinal: 0,
                    delta,
                  },
                },
              },
            },
          ],
        });
      expect(broadcast.mock.calls.map(([event]) => [event.id, event.mutation_cursor])).toEqual([
        [0, undefined],
        [0, undefined],
      ]);
    });
  });

  it('reads native v2 assistant answers for callbacks', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    const user = { id: 'msg_v2_user', type: 'user', time: { created: 1 }, text: 'prompt' };
    const assistant = {
      id: 'msg_v2_assistant',
      type: 'assistant',
      time: { created: 2, completed: 3 },
      content: [
        { type: 'text', text: 'native answer' },
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          state: { status: 'completed', input: {}, content: [] },
        },
      ],
    };
    for (const message of [user, assistant])
      await publish(stub, 'conversation.message.updated', {
        sessionID: kiloSessionId,
        source,
        message,
        parentID: user.id,
      });
    await runInDurableObject(stub, instance => {
      const answer = { text: 'native answer', tools: [{ name: 'shell', status: 'completed' }] };
      expect(
        instance.eventQueries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, user.id)
      ).toEqual(answer);
      expect(
        instance.eventQueries.getRecentAssistantAnswersForUserMessage(
          sessionId,
          kiloSessionId,
          user.id
        )
      ).toEqual([answer]);
    });
  });

  it('does not accept a native source or message for a different session identity', async () => {
    const { stub, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: 'ses_other', source });
    await publish(stub, 'conversation.message.updated', {
      sessionID: 'ses_other',
      source,
      message: { id: 'msg_invalid', type: 'user', time: { created: 1 }, text: 'foreign' },
    });
    expect((await stub.getSessionMessagesPage())?.messages).toEqual([]);
  });

  it('retains stable row identities while mutations advance independently', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_first', 1) });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_first', 'prt_first', 'before'),
    });
    const before = await stub.getSessionMessagesPage();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_later', 2) });
    await runInDurableObject(stub, async (instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const row = queries.findByEntityId('part/msg_first/prt_first');
      await instance.onEvents({
        events: [
          {
            type: 'message.part.updated',
            properties: { part: part(kiloSessionId, 'msg_first', 'prt_first', 'after') },
          },
        ],
      });
      const next = queries.findByEntityId('part/msg_first/prt_first');
      expect(next?.id).toBe(row?.id);
      expect(next?.mutation_cursor).toBeGreaterThan(before?.updateCursor ?? 0);
      const updates = queries.findByFilters({ afterCursor: before?.updateCursor ?? 0 });
      expect(updates.map(event => event.id)).toContain(row?.id);
      expect(updates.map(event => event.mutation_cursor)).toEqual(
        [...updates.map(event => event.mutation_cursor)].sort((a, b) => (a ?? 0) - (b ?? 0))
      );
      expect(queries.getTotalCostMicrodollars(sessionId, kiloSessionId)).toBe(0);
    });
  });

  it('bounds native replay reads by event ID independently of mutation cursors', async () => {
    const { stub, sessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const input = {
        executionId: '',
        sessionId,
        streamEventType: 'output',
        payload: '{}',
        timestamp: 1,
      };
      const first = queries.upsert({ ...input, entityId: 'first' });
      const second = queries.insert(input);
      queries.insert(input);
      queries.upsert({ ...input, entityId: 'first', timestamp: 2 });
      const filters = { fromId: first, toId: second };
      expect(queries.findByFilters(filters).map(event => event.id)).toEqual([second]);
      expect([...queries.iterateByFilters(filters)].map(event => event.id)).toEqual([second]);
      expect(queries.findByFilters({ toId: first }).map(event => event.id)).toEqual([first]);
    });
  });

  it('rolls cursor allocation and row insertion back as one transaction', async () => {
    const { stub, sessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      const cursor = queries.getUpdateCursor();
      expect(() =>
        state.storage.transactionSync(() => {
          queries.insert({
            executionId: '',
            sessionId,
            streamEventType: 'output',
            payload: '{}',
            timestamp: 1,
          });
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      expect(queries.getUpdateCursor()).toBe(cursor);
      expect(queries.getLatestEventId()).toBeNull();
    });
  });

  it('does not allocate a mutation cursor for an idempotent unique insert', async () => {
    const { stub, sessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const input = {
        executionId: '',
        sessionId,
        streamEventType: 'output',
        payload: '{}',
        timestamp: 1,
        entityId: 'unique',
      };
      expect(queries.insertUnique(input)).toBeGreaterThan(0);
      const cursor = queries.getUpdateCursor();
      expect(queries.insertUnique(input)).toBeNull();
      expect(queries.getUpdateCursor()).toBe(cursor);
    });
  });

  it('pages chronologically even when older native rows arrive after live rows', async () => {
    const { stub, kiloSessionId, peer } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_newest', 300) });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_oldest', 100) });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_middle', 200) });
    const latest = await stub.getSessionMessagesPage({ limit: 2 });
    expect(latest?.messages.map(item => item.info.id)).toEqual(['msg_middle', 'msg_newest']);
    expect(latest?.nextCursor).toBeTypeOf('string');
    const older = await stub.getSessionMessagesPage({
      limit: 2,
      cursor: latest?.nextCursor ?? undefined,
    });
    expect(older?.messages.map(item => item.info.id)).toEqual(['msg_oldest']);
    expect(older?.nextCursor).toBeNull();
    expect(peer.prepareCalls).toHaveLength(0);
    expect(peer.deliverCalls).toHaveLength(0);
  });

  it('keeps timestamp-less legacy rows in stable native identity order', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', {
      info: { id: 'msg_b', role: 'user', sessionID: kiloSessionId },
    });
    await publish(stub, 'message.updated', {
      info: { id: 'msg_a', role: 'user', sessionID: kiloSessionId },
    });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_timestamped', 1) });
    expect((await stub.getSessionMessagesPage())?.messages.map(item => item.info.id)).toEqual([
      'msg_a',
      'msg_b',
      'msg_timestamped',
    ]);
  });

  it('preserves native creation time when later message updates omit it', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_first', 5) });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_second', 10) });
    await publish(stub, 'message.updated', {
      info: { id: 'msg_first', role: 'user', sessionID: kiloSessionId, time: { completed: 15 } },
    });
    const page = await stub.getSessionMessagesPage();
    expect(page?.messages.map(item => item.info.id)).toEqual(['msg_first', 'msg_second']);
    expect(page?.messages[0].info.time).toMatchObject({ created: 5, completed: 15 });
  });

  it('merges textless updates without treating explicit empty text as omitted', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_text', 1) });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_text', 'prt_text', 'streamed'),
    });
    await publish(stub, 'message.part.delta', {
      sessionID: kiloSessionId,
      messageID: 'msg_text',
      partID: 'prt_text',
      field: 'text',
      delta: ' text',
    });
    await publish(stub, 'message.part.updated', {
      part: {
        id: 'prt_text',
        sessionID: kiloSessionId,
        messageID: 'msg_text',
        type: 'text',
        time: { end: 10 },
      },
    });
    expect((await stub.getSessionMessagesPage())?.messages[0].parts[0]).toMatchObject({
      text: 'streamed text',
      time: { end: 10 },
    });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_text', 'prt_text', ''),
    });
    expect((await stub.getSessionMessagesPage())?.messages[0].parts[0].text).toBe('');
  });

  it('orders parts by native identity rather than late hydration arrival', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_parts', 1) });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_parts', 'prt_b'),
    });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_parts', 'prt_a'),
    });
    expect((await stub.getSessionMessagesPage())?.messages[0].parts.map(item => item.id)).toEqual([
      'prt_a',
      'prt_b',
    ]);
  });

  it('persists deletions as cursor-bearing tombstones', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_remove', 1) });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_remove', 'prt_remove'),
    });
    const before = await stub.getSessionMessagesPage();
    await publish(stub, 'message.part.removed', {
      sessionID: kiloSessionId,
      messageID: 'msg_remove',
      partID: 'prt_remove',
    });
    expect((await stub.getSessionMessagesPage())?.messages[0].parts).toEqual([]);
    await publish(stub, 'message.removed', { sessionID: kiloSessionId, messageID: 'msg_remove' });
    expect((await stub.getSessionMessagesPage())?.messages).toEqual([]);
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      expect(
        queries
          .findByFilters({ afterCursor: before?.updateCursor ?? 0 })
          .map(row => readNativeEventPayload(row.payload)?.event)
      ).toEqual(['message.part.removed', 'message.removed']);
    });
  });

  it('authorizes descendants against the registered root and isolates child pages', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const grandchild = nativeId();
    await publish(stub, 'session.created', { info: { id: child, parentID: kiloSessionId } });
    await publish(stub, 'session.created', { info: { id: grandchild, parentID: child } });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_root', 1) });
    await publish(stub, 'message.updated', { info: message(child, 'msg_child', 2) });
    await publish(stub, 'message.updated', { info: message(grandchild, 'msg_grandchild', 3) });
    expect(
      (await stub.getSessionMessagesPage({ kiloSessionId: child }))?.messages.map(
        item => item.info.id
      )
    ).toEqual(['msg_child']);
    expect((await stub.getSessionMessagesPage({ kiloSessionId: grandchild }))?.info).toMatchObject({
      id: grandchild,
      parentID: child,
    });
    expect((await stub.getSessionMessagesPage())?.messages.map(item => item.info.id)).toEqual([
      'msg_root',
    ]);
  });

  it('rejects foreign selectors, native roots and cross-session cursors', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const foreign = nativeId();
    await publish(stub, 'session.created', { info: { id: child, parentID: kiloSessionId } });
    await publish(stub, 'session.updated', { info: { id: foreign } });
    for (let index = 0; index < 2; index += 1)
      await publish(stub, 'message.updated', { info: message(child, `msg_child_${index}`, index) });
    const page = await stub.getSessionMessagesPage({ kiloSessionId: child, limit: 1 });
    expect(await stub.getSessionMessagesPage({ kiloSessionId: foreign })).toBeNull();
    expect(await stub.getSessionMessagesPage({ expectedRootKiloSessionId: foreign })).toBeNull();
    await runInDurableObject(stub, async instance => {
      await expect(
        instance.getSessionMessagesPage({ cursor: page?.nextCursor ?? undefined })
      ).rejects.toThrow('another session');
      await expect(instance.getSessionMessagesPage({ cursor: 'not-a-cursor' })).rejects.toThrow(
        'Invalid session history cursor'
      );
    });
  });

  it('returns a consistent watermark and all-native cost rather than page cost', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'session.updated', { info: { id: kiloSessionId, title: 'Native title' } });
    for (let index = 0; index < 3; index += 1)
      await publish(stub, 'message.updated', {
        info: {
          id: `msg_assistant_${index}`,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: index },
          cost: 0.25,
        },
      });
    const page = await stub.getSessionMessagesPage({ limit: 1 });
    expect(page?.messages).toHaveLength(1);
    expect(page?.totalCostMicrodollars).toBe(750_000);
    expect(await stub.getSession()).toMatchObject({
      title: 'Native title',
      totalCostMicrodollars: 750_000,
      updateCursor: page?.updateCursor,
    });
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      expect(
        queries
          .findByFilters({ throughCursor: page?.updateCursor })
          .every(row => (row.mutation_cursor ?? 0) <= (page?.updateCursor ?? 0))
      ).toBe(true);
    });
  });

  it('bounds actual UTF-8 pages and defers whole messages without dropping them', async () => {
    const { stub, kiloSessionId } = await fixture();
    const text = '\u00e9'.repeat(350_000);
    for (let index = 0; index < 7; index += 1) {
      await publish(stub, 'message.updated', {
        info: message(kiloSessionId, `msg_bytes_${index}`, index + 1),
      });
      await publish(stub, 'message.part.updated', {
        part: part(kiloSessionId, `msg_bytes_${index}`, `prt_bytes_${index}`, text),
      });
    }
    const first = await stub.getSessionMessagesPage();
    expect(new TextEncoder().encode(JSON.stringify(first)).byteLength).toBeLessThanOrEqual(
      MAX_SESSION_PAGE_BYTES
    );
    expect(first?.omittedItemCount).toBe(0);
    const second = await stub.getSessionMessagesPage({ cursor: first?.nextCursor ?? undefined });
    expect(
      [...(second?.messages ?? []), ...(first?.messages ?? [])].map(item => item.info.id)
    ).toEqual(Array.from({ length: 7 }, (_, index) => `msg_bytes_${index}`));
    expect(second?.nextCursor).toBeNull();
  });

  it('reports individually oversized message content while advancing pagination', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_huge', 2) });
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_old', 1) });
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      for (let index = 0; index < 4; index += 1)
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'kilocode',
          entityId: `part/msg_huge/prt_${index}`,
          timestamp: 1,
          payload: JSON.stringify({
            event: 'message.part.updated',
            type: 'message.part.updated',
            properties: {
              part: part(kiloSessionId, 'msg_huge', `prt_${index}`, 'x'.repeat(1_400_000)),
            },
          }),
        });
    });
    const first = await stub.getSessionMessagesPage({ limit: 1 });
    expect(new TextEncoder().encode(JSON.stringify(first)).byteLength).toBeLessThanOrEqual(
      MAX_SESSION_PAGE_BYTES
    );
    expect(first?.omittedItemCount).toBeGreaterThan(0);
    expect(
      (await stub.getSessionMessagesPage({ cursor: first?.nextCursor ?? undefined }))?.messages[0]
        .info.id
    ).toBe('msg_old');
  });

  it('loads part payloads once per size batch', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_many', 1) });
    await stub.onEvents({
      events: Array.from({ length: 130 }, (_, index) => ({
        type: 'message.part.updated',
        properties: {
          part: part(kiloSessionId, 'msg_many', `prt_${String(index).padStart(3, '0')}`),
        },
      })),
    });
    await runInDurableObject(stub, (_instance, state) => {
      const statements: string[] = [];
      const db = drizzle(state.storage, {
        logger: { logQuery: query => statements.push(query) },
      });
      const page = readSessionMessagesPage({
        db,
        storage: state.storage,
        queries: createSessionEventQueries(db, state.storage),
        sessionId,
        rootKiloSessionId: kiloSessionId,
        kiloSessionId,
        metadata: null,
      });
      if (page.source.version !== 'v1') throw new Error('Expected a v1 history page');
      expect(page.messages[0]?.parts.map(item => item.id)).toEqual(
        Array.from({ length: 130 }, (_, index) => `prt_${String(index).padStart(3, '0')}`)
      );
      const payloadReads = statements.filter(
        query =>
          query.startsWith('select') &&
          query.includes(`json_extract("payload", '$.properties.part')`) &&
          !query.includes('length(')
      );
      expect(payloadReads).toHaveLength(3);
    });
  });

  it('reads a part again when a skipped part leaves room for it', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_skip', 1) });
    await runInDurableObject(stub, (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const store = (id: string, value: Record<string, unknown>) =>
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'kilocode',
          entityId: `part/msg_skip/${id}`,
          timestamp: 1,
          payload: JSON.stringify({
            event: 'message.part.updated',
            type: 'message.part.updated',
            properties: { part: value },
          }),
        });
      // No `type`: the page skips it, so the next part fits although the projection excluded it.
      for (const id of ['prt_a', 'prt_b'])
        store(id, {
          id,
          sessionID: kiloSessionId,
          messageID: 'msg_skip',
          text: 'x'.repeat(1_400_000),
        });
      store('prt_c', part(kiloSessionId, 'msg_skip', 'prt_c', 'y'.repeat(1_400_000)));
    });
    const page = await stub.getSessionMessagesPage();
    expect(page?.messages[0]?.parts.map(item => item.id)).toEqual(['prt_c']);
    expect(page?.omittedItemCount).toBe(2);
  });

  it('reads staged history batches through the scope and chronological index without sorting', async () => {
    const { stub, kiloSessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      for (const scope of ['', kiloSessionId])
        for (let index = 79; index >= 0; index -= 1)
          db.insert(historyImport)
            .values({
              entity_id: `${scope}/${index.toString().padStart(3, '0')}`,
              kilo_session_id: scope,
              payload: '{}',
              timestamp: Math.floor(index / 2),
            })
            .run();
      for (const scope of ['', kiloSessionId]) {
        const batch = db
          .select()
          .from(historyImport)
          .where(eq(historyImport.kilo_session_id, scope))
          .orderBy(asc(historyImport.timestamp), asc(historyImport.entity_id))
          .limit(20);
        const plan = db.all<{ detail: string }>(sql`EXPLAIN QUERY PLAN ${batch.getSQL()}`);
        expect(plan.map(row => row.detail)).toEqual([
          'SEARCH history_import USING INDEX idx_history_import_scope_timestamp_entity (kilo_session_id=?)',
        ]);
        for (let offset = 0; offset < 80; offset += 20) {
          const rows = batch.all();
          expect(rows.map(row => row.entity_id)).toEqual(
            Array.from(
              { length: 20 },
              (_, index) => `${scope}/${(offset + index).toString().padStart(3, '0')}`
            )
          );
          for (const row of rows)
            db.delete(historyImport).where(eq(historyImport.entity_id, row.entity_id)).run();
        }
        expect(batch.all()).toEqual([]);
      }
    });
  });

  it('looks up removals once after async staging and preserves newer message and part tombstones', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.delete('client_history_hydration');
      const statements: string[] = [];
      const db = drizzle(state.storage, {
        logger: { logQuery: query => statements.push(query) },
      });
      const queries = createSessionEventQueries(db, state.storage);
      const messages = Array.from({ length: 60 }, (_, index) => ({
        info: message(kiloSessionId, `msg_bulk_${index}`, index),
        parts: Array.from({ length: 3 }, (_, partIndex) =>
          part(kiloSessionId, `msg_bulk_${index}`, `prt_bulk_${index}_${partIndex}`)
        ),
      }));
      const remove = (type: string, messageID: string, partID?: string) =>
        persistSessionEvent({
          sessionId,
          queries,
          partText: bufferFor(queries),
          event: {
            type,
            properties: { sessionID: kiloSessionId, messageID, ...(partID ? { partID } : {}) },
          },
        });
      const ingest = {
        getCloudAgentRootSessionSnapshot: async () => ({
          kiloSessionId,
          cloudAgentSessionId: sessionId,
          snapshot: { kind: 'value', info: snapshot(kiloSessionId), byteLength: 1 },
        }),
        getCloudAgentRootSessionMessages: async () => {
          await Promise.resolve();
          remove('message.removed', 'msg_bulk_0');
          remove('message.part.removed', 'msg_bulk_1', 'prt_bulk_1_0');
          return {
            kiloSessionId,
            cloudAgentSessionId: sessionId,
            history: { messages, nextCursor: null, omittedItemCount: 0 },
          };
        },
      } as unknown as SessionIngestBinding;
      await hydrateSessionHistory({
        db,
        storage: state.storage,
        queries,
        partText: bufferFor(queries),
        ingest,
        sessionId,
        kiloSessionId,
        userId: USER_ID,
        isCurrent: () => true,
        broadcast: () => undefined,
      });
      const lookups = statements.filter(
        query =>
          query.startsWith('select') &&
          query.includes('from "events"') &&
          query.includes('$.properties.messageID') &&
          query.includes('$.properties.sessionID')
      );
      expect(lookups).toHaveLength(1);
      expect(queries.findByEntityId('part/msg_bulk_0/prt_bulk_0_0')).toBeNull();
      expect(
        readNativeEventPayload(
          queries.findByEntityId('part/msg_bulk_1/prt_bulk_1_0')?.payload ?? ''
        )?.event
      ).toBe('message.part.removed');
      expect(queries.findByEntityId('part/msg_bulk_1/prt_bulk_1_1')).not.toBeNull();
      remove('message.removed', 'msg_bulk_2');
      expect(readHistoryHydration(state.storage)?.phase).toBe('complete');
    });
    const page = await stub.getSessionMessagesPage({ limit: 100 });
    expect(page?.messages.map(item => item.info.id)).not.toContain('msg_bulk_0');
    expect(page?.messages.map(item => item.info.id)).not.toContain('msg_bulk_2');
    expect(page?.messages.find(item => item.info.id === 'msg_bulk_1')?.parts).toHaveLength(2);
  });

  it('stages root history without overwriting fresher live rows or tombstones', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await publish(stub, 'message.updated', { info: message(kiloSessionId, 'msg_live', 20) });
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_live', 'prt_live', 'fresh'),
    });
    await publish(stub, 'message.removed', { sessionID: kiloSessionId, messageID: 'msg_removed' });
    await runInDurableObject(stub, async (_instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      state.storage.kv.delete('client_history_hydration');
      const ingest = {
        getCloudAgentRootSessionSnapshot: vi.fn().mockResolvedValue({
          kiloSessionId,
          cloudAgentSessionId: sessionId,
          snapshot: { kind: 'value', info: snapshot(kiloSessionId), byteLength: 1 },
        }),
        getCloudAgentRootSessionMessages: vi.fn().mockResolvedValue({
          kiloSessionId,
          cloudAgentSessionId: sessionId,
          history: {
            messages: [
              {
                info: message(kiloSessionId, 'msg_live', 20),
                parts: [part(kiloSessionId, 'msg_live', 'prt_live', 'stale')],
              },
              { info: message(kiloSessionId, 'msg_removed', 5), parts: [] },
              { info: message(kiloSessionId, 'msg_history', 1), parts: [] },
            ],
            nextCursor: null,
            omittedItemCount: 0,
          },
        }),
      } as unknown as SessionIngestBinding;
      await hydrateSessionHistory({
        db: drizzle(state.storage),
        storage: state.storage,
        queries,
        partText: bufferFor(queries),
        ingest,
        sessionId,
        kiloSessionId,
        userId: USER_ID,
        isCurrent: () => true,
        broadcast: () => undefined,
      });
      expect(
        readNativeEventPayload(queries.findByEntityId('part/msg_live/prt_live')?.payload ?? '')
          ?.properties.part
      ).toMatchObject({ text: 'fresh' });
      expect(
        readNativeEventPayload(queries.findByEntityId('message/msg_removed')?.payload ?? '')?.event
      ).toBe('message.removed');
      expect(readHistoryHydration(state.storage)?.phase).toBe('complete');
      expect(drizzle(state.storage).select().from(historyImport).all()).toEqual([]);
    });
    expect((await stub.getSessionMessagesPage())?.messages.map(item => item.info.id)).toEqual([
      'msg_history',
      'msg_live',
    ]);
  });

  it('finishes hydration when ingest holds no root history or child export', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const child = nativeId();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      state.storage.kv.delete('client_history_hydration');
      const ingest = {
        getCloudAgentRootSessionSnapshot: vi.fn().mockResolvedValue(null),
        getCloudAgentRootSessionMessages: vi.fn().mockResolvedValue(null),
        fetch: vi.fn().mockResolvedValue(new Response('missing', { status: 404 })),
      } as unknown as SessionIngestBinding;
      const input = {
        db,
        storage: state.storage,
        queries,
        partText: bufferFor(queries),
        ingest,
        sessionId,
        userId: USER_ID,
        isCurrent: () => true,
        broadcast: () => undefined,
      };
      await hydrateSessionHistory({ ...input, kiloSessionId });
      expect(readHistoryHydration(state.storage)?.phase).toBe('complete');
      await hydrateSessionHistory({
        ...input,
        kiloSessionId: child,
        rootKiloSessionId: kiloSessionId,
      });
      expect(readHistoryHydration(state.storage, child)?.phase).toBe('complete');
      await hydrateSessionHistory({ ...input, kiloSessionId });
      await hydrateSessionHistory({
        ...input,
        kiloSessionId: child,
        rootKiloSessionId: kiloSessionId,
      });
      expect(ingest.getCloudAgentRootSessionMessages).toHaveBeenCalledTimes(1);
      expect(ingest.fetch).toHaveBeenCalledTimes(1);
    });
  });

  it('hydrates only v1 sessions from session-ingest', async () => {
    for (const version of ['v1', 'v2'] as const) {
      const { stub, sessionId, kiloSessionId } = await fixture();
      if (version === 'v2')
        await publish(stub, 'conversation.source', {
          sessionID: kiloSessionId,
          source: {
            version: 'v2',
            session: {
              id: kiloSessionId,
              location: { directory: '/workspace/app' },
              time: { created: 1, updated: 2 },
            },
          },
        });
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.kv.delete('client_history_hydration');
        const messages = vi.fn().mockResolvedValue(null);
        instance.env.SESSION_INGEST = {
          getCloudAgentRootSessionSnapshot: vi.fn().mockResolvedValue(null),
          getCloudAgentRootSessionMessages: messages,
        } as unknown as SessionIngestBinding;
        // The fixture leaves no parsed metadata, and hydration needs the owner id.
        Reflect.set(
          instance,
          'metadata',
          parseSessionMetadata({
            metadataSchemaVersion: 2,
            identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
            auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
            agent: { mode: 'code', model: 'test/model' },
            lifecycle: { version: 1, timestamp: 1 },
          })
        );
        await instance.getSessionToolPartDetail({
          messageId: 'msg_missing',
          partId: 'prt_missing',
        });
        await instance.getSessionMessagesPage();
        expect(messages).toHaveBeenCalledTimes(version === 'v1' ? 1 : 0);
      });
    }
  });

  it.each([
    ['a transcript', true],
    ['no transcript', false],
  ])(
    'asks ingest only for the canonical owner and root, and applies nothing when it answers %s for another session',
    async (_kind, withTranscript) => {
      const { stub, sessionId, kiloSessionId } = await fixture();
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.kv.delete('client_history_hydration');
        const snapshotRead = vi.fn().mockResolvedValue(null);
        // Ingest answers for a different Cloud Agent session than this one.
        const messages = vi.fn().mockResolvedValue({
          kiloSessionId,
          cloudAgentSessionId: 'workspace_99999999-9999-4999-8999-999999999999',
          history: withTranscript
            ? {
                messages: [{ info: message(kiloSessionId, 'msg_foreign', 1), parts: [] }],
                nextCursor: null,
                omittedItemCount: 0,
              }
            : null,
        });
        instance.env.SESSION_INGEST = {
          getCloudAgentRootSessionSnapshot: snapshotRead,
          getCloudAgentRootSessionMessages: messages,
        } as unknown as SessionIngestBinding;
        Reflect.set(
          instance,
          'metadata',
          parseSessionMetadata({
            metadataSchemaVersion: 2,
            identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
            auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
            agent: { mode: 'code', model: 'test/model' },
            lifecycle: { version: 1, timestamp: 1 },
          })
        );
        await expect(instance.getSessionMessagesPage()).rejects.toThrow();
        expect(snapshotRead).toHaveBeenCalledWith({ kiloUserId: USER_ID, kiloSessionId });
        expect(messages).toHaveBeenCalledWith(
          expect.objectContaining({ kiloUserId: USER_ID, kiloSessionId })
        );
        const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
        expect(queries.findByEntityId('message/msg_foreign')).toBeNull();
        expect(readHistoryHydration(state.storage)?.phase).not.toBe('complete');
      });
    }
  );

  it('connects the stream when history hydration fails', async () => {
    const { stub } = await fixture();
    await runInDurableObject(stub, async instance => {
      vi.spyOn(instance as never, 'ensureClientHistory').mockRejectedValue(
        new Error('ingest unavailable')
      );
      const response = await instance.fetch(
        new Request('http://do/stream', { headers: { Upgrade: 'websocket' } })
      );
      expect(response.status).toBe(101);
      response.webSocket?.accept();
      response.webSocket?.close();
    });
  });

  it('validates a complete child archive before publishing any staged rows', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const child = nativeId();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      const fetchExport = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            info: snapshot(child),
            messages: [{ info: message(child, 'msg_child_old', 1), parts: [] }],
          }).slice(0, -1)
        )
      );
      const ingest = { fetch: fetchExport } as unknown as SessionIngestBinding;
      const input = {
        db,
        storage: state.storage,
        queries,
        partText: bufferFor(queries),
        ingest,
        sessionId,
        kiloSessionId: child,
        rootKiloSessionId: kiloSessionId,
        userId: USER_ID,
        ingestCredential: { 'X-Internal-Secret': 'internal-test-secret' },
        isCurrent: () => true,
        broadcast: vi.fn(),
      };
      await expect(hydrateSessionHistory(input)).rejects.toThrow('Incomplete');
      expect(queries.findByEntityId('message/msg_child_old')).toBeNull();
      expect(input.broadcast).not.toHaveBeenCalled();
      const valid = new Response(
        JSON.stringify({
          info: snapshot(child),
          messages: [
            {
              info: message(child, 'msg_child_current', 2),
              parts: [part(child, 'msg_child_current', 'prt_child')],
            },
          ],
        })
      );
      fetchExport.mockResolvedValue(valid);
      await hydrateSessionHistory(input);
      expect(queries.findByEntityId('message/msg_child_old')).toBeNull();
      expect(queries.findByEntityId('message/msg_child_current')).not.toBeNull();
      expect(readHistoryHydration(state.storage, child)?.phase).toBe('complete');
    });
  });

  it('finishes a child export that streams for longer than a reader waits', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    const child = nativeId();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      const archive = new TextEncoder().encode(
        JSON.stringify({
          info: snapshot(child),
          messages: [{ info: message(child, 'msg_child_slow', 1), parts: [] }],
        })
      );
      const half = Math.floor(archive.length / 2);
      let pulls = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) return controller.enqueue(archive.slice(0, half));
          // The export is still streaming after the reader's wait has passed.
          vi.setSystemTime(Date.now() + HISTORY_HYDRATION_WAIT_MS + 10_000);
          controller.enqueue(archive.slice(half));
          controller.close();
        },
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        await hydrateSessionHistory({
          db,
          storage: state.storage,
          queries,
          partText: bufferFor(queries),
          ingest: {
            fetch: vi.fn().mockResolvedValue(new Response(body)),
          } as unknown as SessionIngestBinding,
          sessionId,
          kiloSessionId: child,
          rootKiloSessionId: kiloSessionId,
          userId: USER_ID,
          isCurrent: () => true,
          broadcast: () => undefined,
        });
      } finally {
        vi.useRealTimers();
      }
      expect(queries.findByEntityId('message/msg_child_slow')).not.toBeNull();
      expect(readHistoryHydration(state.storage, child)?.phase).toBe('complete');
    });
  });

  it('retains skipped and failed auto-commit results for each repository across replay', async () => {
    const { stub } = await fixture();
    for (const repository of ['org/first', 'org/second']) {
      await publish(stub, 'autocommit_completed', {
        messageId: 'msg_multi_repo',
        repository,
        skipped: true,
      });
      await publish(stub, 'autocommit_completed', {
        messageId: 'msg_failed_multi_repo',
        repository,
        success: false,
        error: 'Commit failed',
      });
    }
    await runInDurableObject(stub, (_instance, state) => {
      const rows = drizzle(state.storage).select().from(events).all();
      const commits = rows
        .map(row => readNativeEventPayload(row.payload))
        .filter(event => event?.type === 'autocommit_completed')
        .map(event => event?.properties);
      expect(commits).toHaveLength(4);
      expect(commits).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ messageId: 'msg_multi_repo', repository: 'org/first' }),
          expect.objectContaining({ messageId: 'msg_multi_repo', repository: 'org/second' }),
          expect.objectContaining({ messageId: 'msg_failed_multi_repo', repository: 'org/first' }),
          expect.objectContaining({ messageId: 'msg_failed_multi_repo', repository: 'org/second' }),
        ])
      );
    });
  });

  it('restores full current retry status and bounded commit bootstrap without transcript replay', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publish(stub, 'session.status', {
      sessionID: kiloSessionId,
      status: { type: 'retry', attempt: 3, message: 'retrying', next: 12345 },
    });
    for (let index = 0; index < 105; index += 1)
      await publish(stub, 'autocommit_completed', {
        commitHash: index.toString(16).padStart(40, '0'),
        commitMessage: `commit ${index}`,
        userMessageId: 'msg_commit',
        messageId: `msg_commit_${index}`,
        committedAt: new Date(index + 1).toISOString(),
        pushStatus: 'pushed',
      });
    await runInDurableObject(stub, (instance, state) => {
      const queries = createSessionEventQueries(drizzle(state.storage), state.storage);
      const ancillary = queries.readAncillaryBootstrap();
      expect(ancillary.events).toHaveLength(100);
      expect(ancillary.omittedItemCount).toBe(5);
      expect(new TextEncoder().encode(JSON.stringify(ancillary.events)).byteLength).toBeLessThan(
        1_048_576
      );
      const derive = Reflect.get(instance, 'deriveSessionStatus') as () => unknown;
      expect(derive.call(instance)).toEqual({
        type: 'retry',
        attempt: 3,
        message: 'retrying',
        next: 12345,
      });
    });
  });

  it('reads ancillary bootstrap in constant statements with ordered greedy selection', async () => {
    const { stub, sessionId } = await fixture();
    await runInDurableObject(stub, async (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      const store = (name: string, timestamp: number, padding: number) =>
        queries.upsert({
          executionId: '',
          sessionId,
          streamEventType: 'kilocode',
          entityId: `commit/${name}`,
          timestamp,
          payload: JSON.stringify({
            event: 'autocommit_completed',
            type: 'autocommit_completed',
            properties: { commitMessage: name, padding: 'x'.repeat(padding) },
          }),
        });
      store('old', 10, 100);
      store('tie-low', 20, 100);
      store('tie-high', 20, 100);
      store('oversized', 30, 900);
      store('newest', 40, 200);

      const statements: string[] = [];
      const measuredDb = drizzle(state.storage, {
        logger: { logQuery: query => statements.push(query) },
      });
      const measured = createSessionEventQueries(measuredDb, state.storage);
      const messages = (events: Array<{ payload: string }>) =>
        events.map(
          event =>
            (JSON.parse(event.payload) as { properties: { commitMessage: string } }).properties
              .commitMessage
        );

      statements.length = 0;
      const bounded = measured.readAncillaryBootstrap(2_000, 10);
      expect(statements).toHaveLength(1);
      expect(messages(bounded.events)).toEqual(['tie-high', 'newest']);
      expect(bounded.omittedItemCount).toBe(3);

      statements.length = 0;
      const limited = measured.readAncillaryBootstrap(10_000, 2);
      expect(statements).toHaveLength(1);
      expect(messages(limited.events)).toEqual(['oversized', 'newest']);
      expect(limited.omittedItemCount).toBe(3);
    });
  });

  it('never resurrects seed history over live removals and shares one cursor namespace', async () => {
    const { stub, sessionId, kiloSessionId } = await fixture();
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const queries = createSessionEventQueries(db, state.storage);
      persistSessionEvent({
        sessionId,
        queries,
        partText: bufferFor(queries),
        event: {
          type: 'message.removed',
          properties: { sessionID: kiloSessionId, messageID: 'msg_dead' },
        },
      });
      expect(
        persistSessionEvent({
          sessionId,
          queries,
          partText: bufferFor(queries),
          seed: true,
          event: {
            type: 'message.updated',
            properties: { info: message(kiloSessionId, 'msg_dead', 1) },
          },
        })
      ).toBeNull();
      const row = db.select().from(eventMutationCursor).where(eq(eventMutationCursor.id, 1)).get();
      expect(row?.cursor).toBe(1);
      markHistoryHydrated(state.storage);
      expect(readHistoryHydration(state.storage)?.phase).toBe('complete');
      expect(db.select().from(events).all()).toHaveLength(1);
    });
  });
});

describe('tool previews and authorized tool details', () => {
  const largeOutput = 'output line\n'.repeat(4_000);
  const largeInput = 'c'.repeat(10_000);

  function toolPart(sessionID: string, messageID: string, id: string, output = largeOutput) {
    const content = output.length > 100 ? largeInput : 'small';
    return {
      id,
      sessionID,
      messageID,
      type: 'tool',
      callID: `call_${id}`,
      tool: 'write',
      state: {
        status: 'completed',
        input: { filePath: '/repo/a.ts', content },
        output,
        title: 'a.ts',
        metadata: {},
        time: { start: 1, end: 2 },
      },
    };
  }

  async function publishTool(
    stub: DurableObjectStub<SandboxSessionV2>,
    kiloSessionId: string,
    messageId = 'msg_tool',
    partId = 'prt_tool',
    output = largeOutput
  ) {
    await publish(stub, 'message.updated', { info: message(kiloSessionId, messageId, 1) });
    await publish(stub, 'message.part.updated', {
      part: toolPart(kiloSessionId, messageId, partId, output),
    });
  }

  async function rowCursor(stub: DurableObjectStub<SandboxSessionV2>, entityId: string) {
    return runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select({ cursor: events.mutation_cursor })
        .from(events)
        .where(eq(events.entity_id, entityId))
        .get();
      return row?.cursor;
    });
  }

  it('returns bounded previews with a revision only when requested', async () => {
    const { stub, kiloSessionId } = await fixture();
    await publishTool(stub, kiloSessionId);
    await publishTool(stub, kiloSessionId, 'msg_small', 'prt_small', 'small');
    const full = await stub.getSessionMessagesPage();
    const preview = await stub.getSessionMessagesPage({ toolDisplay: 'preview' });
    const fullParts = full?.messages.flatMap(item => ('parts' in item ? item.parts : []));
    const previewParts = preview?.messages.flatMap(item => ('parts' in item ? item.parts : []));
    expect(fullParts?.find(item => item.id === 'prt_tool')).toMatchObject({
      state: { output: largeOutput },
    });
    const projected = previewParts?.find(item => item.id === 'prt_tool') as
      | (ReturnType<typeof toolPart> & { cloudDetail: { revision: number; omitted: string[] } })
      | undefined;
    expect(projected?.state.output.length).toBeLessThan(5_000);
    expect(projected?.state.input.filePath).toBe('/repo/a.ts');
    expect(projected?.cloudDetail).toMatchObject({
      revision: await rowCursor(stub, 'part/msg_tool/prt_tool'),
      omitted: ['output', 'input.content'],
    });
    expect(previewParts?.find(item => item.id === 'prt_small')).toEqual(
      fullParts?.find(item => item.id === 'prt_small')
    );
    expect(new TextEncoder().encode(JSON.stringify(preview)).byteLength).toBeLessThan(
      new TextEncoder().encode(JSON.stringify(full)).byteLength / 4
    );
    // The preview still parses through the strict client page schema.
    expect(cloudSessionMessagesPageSchema.parse(preview)?.messages).toHaveLength(2);
  });

  it('reads complete stored details for the current revision without waking compute', async () => {
    const { stub, kiloSessionId, peer } = await fixture();
    await publishTool(stub, kiloSessionId);
    const detail = await stub.getSessionToolPartDetail({
      messageId: 'msg_tool',
      partId: 'prt_tool',
    });
    expect(detail).toMatchObject({
      kind: 'found',
      source: { version: 'v1' },
      revision: await rowCursor(stub, 'part/msg_tool/prt_tool'),
      part: { id: 'prt_tool', state: { output: largeOutput, input: { content: largeInput } } },
    });
    expect(peer.fetchCalls).toEqual([]);
    expect(peer.statusCalls).toEqual([]);
    expect(peer.prepareCalls).toEqual([]);
    // A newer row revision is reported, so a client can retire stale details.
    await publishTool(stub, kiloSessionId, 'msg_tool', 'prt_tool', `${largeOutput}more`);
    const newer = await stub.getSessionToolPartDetail({
      messageId: 'msg_tool',
      partId: 'prt_tool',
    });
    expect(newer?.kind === 'found' && newer.revision).toBeGreaterThan(
      detail?.kind === 'found' ? detail.revision : Infinity
    );
  });

  it('hydrates an ingest-only tool before the first detail read without waking compute', async () => {
    const { stub, sessionId, kiloSessionId, peer } = await fixture();
    await runInDurableObject(stub, async (instance, state) => {
      state.storage.kv.delete('client_history_hydration');
      const importedPart = toolPart(kiloSessionId, 'msg_imported', 'prt_imported');
      const readMessages = vi.fn().mockResolvedValue({
        kiloSessionId,
        cloudAgentSessionId: sessionId,
        history: {
          messages: [{ info: message(kiloSessionId, 'msg_imported', 1), parts: [importedPart] }],
          nextCursor: null,
          omittedItemCount: 0,
        },
      });
      const ingest = instance.env.SESSION_INGEST;
      instance.env.SESSION_INGEST = {
        getCloudAgentRootSessionSnapshot: vi.fn().mockResolvedValue(null),
        getCloudAgentRootSessionMessages: readMessages,
      } as unknown as SessionIngestBinding;
      Reflect.set(
        instance,
        'metadata',
        parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId, userId: USER_ID, createdOnPlatform: 'cloud-agent-web' },
          auth: { kiloSessionId, kilocodeToken: 'test-kilo-token' },
          agent: { mode: 'code', model: 'test/model' },
          lifecycle: { version: 1, timestamp: 1 },
        })
      );
      try {
        expect(
          await instance.getSessionToolPartDetail({
            messageId: 'msg_imported',
            partId: 'prt_imported',
          })
        ).toMatchObject({
          kind: 'found',
          source: { version: 'v1' },
          part: {
            id: importedPart.id,
            messageID: importedPart.messageID,
            sessionID: kiloSessionId,
            state: { input: importedPart.state.input, output: importedPart.state.output },
          },
        });
        expect(readMessages).toHaveBeenCalledTimes(1);
        expect(readHistoryHydration(state.storage)?.phase).toBe('complete');
        expect((await instance.getSessionMessagesPage())?.messages).toHaveLength(1);
        expect(readMessages).toHaveBeenCalledTimes(1);
      } finally {
        instance.env.SESSION_INGEST = ingest;
      }
    });
    expect(peer.fetchCalls).toEqual([]);
    expect(peer.statusCalls).toEqual([]);
    expect(peer.prepareCalls).toEqual([]);
  });

  it('keeps a small tool at the hard-cap boundary without reserving an unused marker', async () => {
    const { stub, kiloSessionId } = await fixture();
    const messageId = 'msg_boundary';
    await publish(stub, 'message.updated', { info: message(kiloSessionId, messageId, 1) });
    const text = 'x'.repeat(Math.floor((MAX_SESSION_PAGE_BYTES - 10_000) / 6));
    for (let index = 0; index < 6; index++) {
      await publish(stub, 'message.part.updated', {
        part: part(kiloSessionId, messageId, `prt_${index}`, text),
      });
    }
    await publish(stub, 'message.part.updated', {
      part: toolPart(kiloSessionId, messageId, 'prt_ztool', 'small'),
    });

    const full = await stub.getSessionMessagesPage();
    const preview = await stub.getSessionMessagesPage({ toolDisplay: 'preview' });
    expect(full?.messages[0]?.parts).toHaveLength(7);
    expect(preview?.messages).toEqual(full?.messages);
    expect(preview?.omittedItemCount).toBe(0);
    expect(preview?.nextCursor).toBeNull();
    expect(new TextEncoder().encode(JSON.stringify(preview)).byteLength).toBeLessThanOrEqual(
      MAX_SESSION_PAGE_BYTES
    );
  });

  it('does not reveal removed, foreign-session or non-tool rows', async () => {
    const { stub, kiloSessionId } = await fixture();
    const child = nativeId();
    const foreign = nativeId();
    await publish(stub, 'session.created', { info: { id: child, parentID: kiloSessionId } });
    await publish(stub, 'session.updated', { info: { id: foreign } });
    await publishTool(stub, kiloSessionId);
    await publish(stub, 'message.part.updated', {
      part: part(kiloSessionId, 'msg_tool', 'prt_text'),
    });
    const read = (input: Parameters<SandboxSessionV2['getSessionToolPartDetail']>[0]) =>
      stub.getSessionToolPartDetail(input);
    expect(await read({ messageId: 'msg_tool', partId: 'prt_text' })).toEqual({
      kind: 'not_found',
    });
    expect(await read({ messageId: 'msg_tool', partId: 'prt_missing' })).toEqual({
      kind: 'not_found',
    });
    // The part belongs to the root, not to the selected child.
    expect(await read({ kiloSessionId: child, messageId: 'msg_tool', partId: 'prt_tool' })).toEqual(
      { kind: 'not_found' }
    );
    expect(await read({ kiloSessionId: foreign, messageId: 'msg_tool', partId: 'prt_tool' })).toBe(
      null
    );
    expect(
      await read({ expectedRootKiloSessionId: foreign, messageId: 'msg_tool', partId: 'prt_tool' })
    ).toBeNull();
    await publish(stub, 'message.part.removed', {
      sessionID: kiloSessionId,
      messageID: 'msg_tool',
      partID: 'prt_tool',
    });
    expect(await read({ messageId: 'msg_tool', partId: 'prt_tool' })).toEqual({
      kind: 'not_found',
    });
  });

  it('projects native v2 tool entries and returns one complete call', async () => {
    const { stub, kiloSessionId } = await fixture();
    const source = {
      version: 'v2',
      session: {
        id: kiloSessionId,
        location: { directory: '/workspace/app' },
        time: { created: 1, updated: 2 },
      },
    };
    await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
    const tool = (id: string) => ({
      type: 'tool',
      id,
      name: 'shell',
      state: {
        status: 'completed',
        input: { command: 'cat big' },
        content: [{ type: 'text', text: largeOutput }],
      },
      time: { created: 1, completed: 2 },
    });
    await publish(stub, 'conversation.message.updated', {
      sessionID: kiloSessionId,
      source,
      message: {
        id: 'msg_v2_tools',
        type: 'assistant',
        time: { created: 2 },
        content: [tool('call_a'), tool('call_b')],
      },
    });
    const revision = await rowCursor(stub, 'message/msg_v2_tools');
    const preview = await stub.getSessionMessagesPage({ toolDisplay: 'preview' });
    const first = preview?.messages[0] as
      | { message: { content: Array<Record<string, unknown>> } }
      | undefined;
    const content = first?.message.content ?? [];
    expect(content.map(item => item.cloudDetail)).toMatchObject([{ revision }, { revision }]);
    expect(cloudSessionMessagesPageSchema.parse(preview)?.messages[0]?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ callID: 'call_a', cloudDetail: expect.any(Object) }),
      ])
    );
    const detail = await stub.getSessionToolPartDetail({
      messageId: 'msg_v2_tools',
      partId: 'unused',
      callId: 'call_b',
    });
    expect(detail).toMatchObject({ kind: 'found', source, revision });
    const detailContent = (detail as { message: { content: Array<Record<string, unknown>> } })
      .message.content;
    expect(detailContent[0]?.cloudDetail).toBeDefined();
    expect(detailContent[1]).toEqual(tool('call_b'));
    expect(
      await stub.getSessionToolPartDetail({ messageId: 'msg_v2_tools', partId: 'unused' })
    ).toEqual({ kind: 'not_found' });
  });

  it.each(['v1', 'v2'] as const)(
    'keeps %s preview pages on user-turn boundaries without skipping the partial older turn',
    async version => {
      const { stub, kiloSessionId } = await fixture();
      const source = {
        version: 'v2',
        session: {
          id: kiloSessionId,
          location: { directory: '/workspace/app' },
          time: { created: 1, updated: 8 },
        },
      };
      if (version === 'v2')
        await publish(stub, 'conversation.source', { sessionID: kiloSessionId, source });
      for (let index = 1; index <= 8; index++) {
        const role = index % 3 === 1 ? 'user' : 'assistant';
        if (version === 'v1') {
          await publish(stub, 'message.updated', {
            info: { ...message(kiloSessionId, `msg_turn_${index}`, index), role },
          });
          await publish(stub, 'message.part.updated', {
            part: part(kiloSessionId, `msg_turn_${index}`, `prt_turn_${index}`),
          });
        } else {
          await publish(stub, 'conversation.message.updated', {
            sessionID: kiloSessionId,
            source,
            message: {
              id: `msg_turn_${index}`,
              type: index === 4 ? 'synthetic' : role,
              time: { created: index },
              content: [{ type: 'text', text: `Message ${index}` }],
            },
          });
        }
      }
      const ids = (page: Awaited<ReturnType<typeof stub.getSessionMessagesPage>>) =>
        page?.messages.map(item => ('info' in item ? item.info.id : item.message.id));
      expect(ids(await stub.getSessionMessagesPage({ limit: 4 }))).toEqual([
        'msg_turn_5',
        'msg_turn_6',
        'msg_turn_7',
        'msg_turn_8',
      ]);
      const first = await stub.getSessionMessagesPage({ limit: 4, toolDisplay: 'preview' });
      expect(ids(first)).toEqual(['msg_turn_7', 'msg_turn_8']);
      const second = await stub.getSessionMessagesPage({
        limit: 4,
        toolDisplay: 'preview',
        cursor: first?.nextCursor ?? undefined,
      });
      expect(ids(second)).toEqual(['msg_turn_4', 'msg_turn_5', 'msg_turn_6']);
      const last = await stub.getSessionMessagesPage({
        limit: 4,
        toolDisplay: 'preview',
        cursor: second?.nextCursor ?? undefined,
      });
      expect(ids(last)).toEqual(['msg_turn_1', 'msg_turn_2', 'msg_turn_3']);
      expect(last?.nextCursor).toBeNull();
      expect([first, second, last].map(page => page?.omittedItemCount)).toEqual([0, 0, 0]);
    }
  );

  it('continues preview pages at the soft budget instead of omitting messages', async () => {
    const { stub, kiloSessionId } = await fixture();
    const text = 'x'.repeat(400_000);
    for (let index = 0; index < 4; index += 1) {
      await publish(stub, 'message.updated', {
        info: message(kiloSessionId, `msg_soft_${index}`, index + 1),
      });
      await publish(stub, 'message.part.updated', {
        part: part(kiloSessionId, `msg_soft_${index}`, `prt_soft_${index}`, text),
      });
    }
    const first = await stub.getSessionMessagesPage({ toolDisplay: 'preview' });
    expect(new TextEncoder().encode(JSON.stringify(first)).byteLength).toBeLessThanOrEqual(
      MAX_SESSION_PREVIEW_PAGE_BYTES
    );
    expect(first?.omittedItemCount).toBe(0);
    expect(first?.nextCursor).toBeTruthy();
    expect((await stub.getSessionMessagesPage())?.messages).toHaveLength(4);
  });
});
