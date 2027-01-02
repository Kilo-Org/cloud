import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { jsonStringUtf8ByteLength } from '@kilocode/app-shared/cloud-agent';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { KILO2_IDENTIFIER_MAX_LENGTH } from '@kilocode/session-ingest-contracts';
import type { SandboxControlSessionEventInput } from '../../sandbox-session/sandbox-control-event.js';
import { MAX_INGEST_EVENT_BYTES, slimPersistedKilocodeEvent } from '../../shared/ingest-frame.js';
import {
  materializePreparationEvent,
  readLatestPreparationAttemptForMessage,
} from '../../session/preparation-history.js';
import type { PreparingEventDataV2 } from '../../shared/protocol.js';
import migrations from './drizzle/migrations.js';
import {
  MATERIALIZED_REMOVAL_EVENT_TYPES,
  MATERIALIZED_UPDATE_EVENT_TYPES,
  createSessionEventQueries,
} from './event-queries.js';
import { persistSessionEvent } from './native-events.js';
import { createPartTextBuffer } from './part-text-buffer.js';

const sessionId = 'workspace_child';
const kiloSessionId = 'ses_child';
const userMessageId = 'msg_prompt';
const source = {
  version: 'v2',
  session: {
    id: kiloSessionId,
    location: { directory: '/workspace/app' },
    time: { created: 1, updated: 2 },
  },
};

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const statements: { sql: string; params: SQLInputValue[] }[] = [];
  let transactions = 0;
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        statements.push({ sql: query, params });
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        const rows = statement.all(...params);
        return {
          toArray: () => rows,
          raw: () => ({ toArray: () => rows.map(row => columns.map(column => row[column.name])) }),
          [Symbol.iterator]: () => rows[Symbol.iterator](),
        };
      },
    },
    transactionSync<T>(action: () => T): T {
      transactions++;
      sqlite.exec('BEGIN');
      try {
        const result = action();
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DurableObjectStorage;
  const db = drizzle(storage);
  await migrate(db, migrations);
  const queries = createSessionEventQueries(db, storage);
  const partText = createPartTextBuffer({
    queries,
    onFlushError: error => {
      throw error;
    },
  });
  onTestFinished(() => partText.clear());
  return {
    queries,
    sqlite,
    statements,
    partText,
    transactionCount: () => transactions,
    resetTransactionCount: () => {
      transactions = 0;
    },
    publish: (event: SandboxControlSessionEventInput, seed = false, onBuffered?: () => void) =>
      persistSessionEvent({ sessionId, queries, partText, event, seed, onBuffered }),
  };
}

function selectFrom(sql: string, table: string): boolean {
  return (
    /^\s*select\b/i.test(sql.trim()) && new RegExp(`\\bfrom\\s+"?${table}"?\\b`, 'i').test(sql)
  );
}

function insertInto(sql: string, table: string): boolean {
  return new RegExp(`^\\s*insert\\s+into\\s+"?${table}"?\\b`, 'i').test(sql);
}

function countEnvelopeSerializations<T>(run: () => T): { result: T; count: number } {
  const stringify = JSON.stringify;
  let count = 0;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(value => {
    if (
      typeof value === 'object' &&
      value !== null &&
      'properties' in value &&
      ('type' in value || 'event' in value)
    ) {
      count++;
    }
    return stringify(value);
  });
  try {
    return { result: run(), count };
  } finally {
    spy.mockRestore();
  }
}

function conversationMessageEnvelopeBytes(properties: Record<string, unknown>): number {
  return new TextEncoder().encode(
    JSON.stringify({
      type: 'conversation.message.updated',
      event: 'conversation.message.updated',
      properties,
    })
  ).byteLength;
}

function conversationDelta(
  assistantMessageID: string,
  eventId: string,
  delta: string
): SandboxControlSessionEventInput {
  return {
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: eventId,
        type: 'session.text.delta',
        data: { sessionID: kiloSessionId, assistantMessageID, ordinal: 0, delta },
      },
    },
  };
}

function assistantUpdate(id: string, text: string, parentID?: string, sessionID = kiloSessionId) {
  return {
    type: 'conversation.message.updated',
    properties: {
      sessionID,
      source: { ...source, session: { ...source.session, id: sessionID } },
      message: {
        id,
        type: 'assistant',
        time: { created: 2, completed: 3 },
        content: [{ type: 'text', text }],
      },
      ...(parentID === undefined ? {} : { parentID }),
    },
  };
}

it('snapshot materialized filters include every current session and message update type', async () => {
  const { queries } = await fixture();
  const updateTypes = [...MATERIALIZED_UPDATE_EVENT_TYPES];
  const removalTypes = [...MATERIALIZED_REMOVAL_EVENT_TYPES];
  for (const type of [...updateTypes, ...removalTypes, 'session.error']) {
    queries.insert({
      executionId: 'exec_materialized',
      sessionId,
      streamEventType: 'kilocode',
      payload: JSON.stringify({ event: type, properties: {} }),
      timestamp: 1,
    });
  }

  const storedTypes = (materialized: 'updates' | 'removals') =>
    queries
      .findByFilters({ materialized })
      .map(row => JSON.parse(row.payload).event as string)
      .sort();

  expect(updateTypes).toEqual(
    expect.arrayContaining([
      'session.created',
      'session.updated',
      'session.status',
      'conversation.source',
      'conversation.message.updated',
      'message.updated',
      'message.part.updated',
      'autocommit_completed',
    ])
  );
  expect(removalTypes).toEqual(expect.arrayContaining(['message.removed', 'message.part.removed']));
  expect(storedTypes('updates')).toEqual([...updateTypes].sort());
  expect(storedTypes('removals')).toEqual([...removalTypes].sort());
});

it('rejects a buffered text update whose row is missing and rolls back its batch', async () => {
  const { queries } = await fixture();
  const existingId = queries.insert({
    executionId: 'exec_missing_row',
    sessionId,
    streamEventType: 'kilocode',
    payload: '{"event":"conversation.message.updated"}',
    timestamp: 1,
  });
  queries.insert({
    executionId: 'exec_missing_row',
    sessionId,
    streamEventType: 'kilocode',
    payload: '{"event":"message.part.updated"}',
    timestamp: 2,
  });
  const beforeCursor = queries.getUpdateCursor();

  expect(() =>
    queries.updateBufferedTextRows([
      {
        id: existingId,
        payload: '{"event":"conversation.message.updated","updated":true}',
        timestamp: 3,
      },
      { id: 999_999, payload: '{}', timestamp: 4 },
    ])
  ).toThrow(/no event row 999999/);

  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  expect(queries.findById(existingId)?.payload).toBe('{"event":"conversation.message.updated"}');
});

it('reports a buffered text delta before its text is stored', async () => {
  const { queries, publish } = await fixture();
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_delta',
        messageID: 'msg_delta',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });
  let buffered = 0;
  const stored = publish(
    {
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_delta',
        sessionID: kiloSessionId,
        partID: 'prt_delta',
        field: 'text',
        delta: ' world',
      },
    },
    false,
    () => {
      buffered += 1;
    }
  );
  expect(buffered).toBe(1);
  expect(stored?.id).toBeGreaterThan(0);
  const row = queries.findByEntityId('part/msg_delta/prt_delta');
  expect(JSON.parse(row?.payload ?? 'null')).toMatchObject({
    properties: { part: { text: 'Hello' } },
  });
});

it('reuses the cursor from advanceCursor for buffered native deltas without a cursor read', async () => {
  const { queries, statements, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_cursor_reuse',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  statements.length = 0;
  const stored = publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_cursor_reuse',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_cursor_reuse',
          ordinal: 0,
          delta: ' world',
        },
      },
    },
  });

  expect(stored?.id).toBeGreaterThan(0);
  const cursorReads = statements.filter(statement =>
    selectFrom(statement.sql, 'event_mutation_cursor')
  );
  expect(cursorReads).toHaveLength(0);
  expect(stored?.mutation_cursor).toBe(queries.getUpdateCursor());
});

it('reuses the cursor from advanceCursor for buffered v1 deltas without a cursor read', async () => {
  const { queries, statements, publish } = await fixture();
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_cursor_reuse',
        messageID: 'msg_v1_cursor_reuse',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });
  statements.length = 0;
  const stored = publish({
    type: 'message.part.delta',
    properties: {
      messageID: 'msg_v1_cursor_reuse',
      sessionID: kiloSessionId,
      partID: 'prt_cursor_reuse',
      field: 'text',
      delta: ' world',
    },
  });

  expect(stored?.id).toBeGreaterThan(0);
  const cursorReads = statements.filter(statement =>
    selectFrom(statement.sql, 'event_mutation_cursor')
  );
  expect(cursorReads).toHaveLength(0);
  expect(stored?.mutation_cursor).toBe(queries.getUpdateCursor());
});

it('returns the persisted mutation cursor without reading event_mutation_cursor on event writes', async () => {
  const { queries, statements, publish } = await fixture();
  const cases: {
    name: string;
    event: SandboxControlSessionEventInput;
    seed?: boolean;
  }[] = [
    { name: 'v1 insert', event: { type: 'session.error', properties: {} } },
    {
      name: 'v1 upsert',
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'msg_upsert_cursor',
            sessionID: kiloSessionId,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      },
    },
    {
      name: 'v1 insertUnique',
      seed: true,
      event: {
        type: 'message.updated',
        properties: {
          info: {
            id: 'msg_unique_cursor',
            sessionID: kiloSessionId,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      },
    },
    {
      name: 'conversation source',
      event: {
        type: 'conversation.source',
        properties: {
          sessionID: kiloSessionId,
          source: { ...source, session: { ...source.session, id: kiloSessionId } },
        },
      },
    },
    {
      name: 'conversation message',
      event: {
        type: 'conversation.message.updated',
        properties: {
          sessionID: kiloSessionId,
          source: { ...source, session: { ...source.session, id: kiloSessionId } },
          message: {
            id: 'msg_native_cursor',
            type: 'assistant',
            time: { created: 2 },
            content: [{ type: 'text', text: 'Hello' }],
          },
        },
      } as SandboxControlSessionEventInput,
    },
  ];
  for (const testCase of cases) {
    statements.length = 0;
    const stored = publish(testCase.event, testCase.seed);
    expect(stored, testCase.name).not.toBeNull();
    if (stored === null) continue;
    expect(
      statements.filter(statement => selectFrom(statement.sql, 'event_mutation_cursor')),
      testCase.name
    ).toHaveLength(0);
    expect(stored.mutation_cursor, testCase.name).toBe(queries.getUpdateCursor());
    expect(queries.findById(stored.id)?.mutation_cursor, testCase.name).toBe(
      stored.mutation_cursor
    );
  }

  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_done_cursor',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_native_cursor',
          ordinal: 0,
          delta: ' world',
        },
      },
    },
  });
  statements.length = 0;
  const done = publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_done_cursor_final',
        type: 'session.text.done',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_native_cursor',
          ordinal: 0,
          text: 'Hello world',
        },
      },
    },
  });
  expect(done).not.toBeNull();
  expect(
    statements.filter(statement => selectFrom(statement.sql, 'event_mutation_cursor'))
  ).toHaveLength(0);
  expect(done?.mutation_cursor).toBe(queries.getUpdateCursor());
});

it('writes a batch of entity upserts in one transaction with consecutive cursors', async () => {
  const { queries, statements, transactionCount, resetTransactionCount } = await fixture();
  statements.length = 0;
  resetTransactionCount();

  const written = queries.upsertManyWithCursor([
    {
      executionId: '',
      sessionId,
      streamEventType: 'preparing',
      entityId: 'preparation/attempt/batch-test/step/one',
      payload: '{"revision":1}',
      timestamp: 100,
    },
    {
      executionId: '',
      sessionId,
      streamEventType: 'preparing',
      entityId: 'preparation/attempt/batch-test',
      payload: '{"revision":1}',
      timestamp: 100,
    },
  ]);

  expect(transactionCount()).toBe(1);
  expect(written.map(row => row.cursor)).toEqual([written[0]!.cursor, written[0]!.cursor + 1]);
  expect(
    statements.filter(statement => /\bevent_mutation_cursor\b/i.test(statement.sql))
  ).toHaveLength(1);
  expect(queries.findByEntityId('preparation/attempt/batch-test/step/one')?.mutation_cursor).toBe(
    written[0]!.cursor
  );
  expect(queries.findByEntityId('preparation/attempt/batch-test')?.mutation_cursor).toBe(
    written[1]!.cursor
  );
});

it('writes a buffered conversation .done event once without flushing or reading the row back', async () => {
  const { queries, statements, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_done_once',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_done_delta',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_done_once',
          ordinal: 0,
          delta: ' world',
        },
      },
    },
  });

  statements.length = 0;
  const stored = publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_done_final',
        type: 'session.text.done',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_done_once',
          ordinal: 0,
          text: 'Hello world!',
        },
      },
    },
  });

  expect(stored?.mutation_cursor).toBe(queries.getUpdateCursor());
  const eventInserts = statements.filter(statement => insertInto(statement.sql, 'events'));
  expect(eventInserts).toHaveLength(1);
  const rowReadBacks = statements.filter(
    statement => selectFrom(statement.sql, 'events') && statement.sql.includes('"mutation_cursor"')
  );
  expect(rowReadBacks).toHaveLength(0);
  expect(
    JSON.parse(queries.findByEntityId('message/msg_done_once')?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Hello world!' }] } },
  });
});

it('flushes a buffered message when a .done event names another session', async () => {
  const { queries, partText, statements, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_done_mismatch',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_mismatch_delta',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_done_mismatch',
          ordinal: 0,
          delta: ' buffered',
        },
      },
    },
  });

  statements.length = 0;
  const stored = publish({
    type: 'conversation.event',
    properties: {
      sessionID: 'ses_other',
      source: { version: 'v2' },
      event: {
        id: 'evt_mismatch_done',
        type: 'session.text.done',
        data: {
          sessionID: 'ses_other',
          assistantMessageID: 'msg_done_mismatch',
          ordinal: 0,
          text: 'ignore',
        },
      },
    },
  });

  expect(stored?.id).toBe(0);
  expect(partText.get('message/msg_done_mismatch', 'message')).toBeUndefined();
  expect(
    JSON.parse(queries.findByEntityId('message/msg_done_mismatch')?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Hello buffered' }] } },
  });
});

it('restores the buffered message when a .done upsert throws inside the transaction', async () => {
  const { queries, partText, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_done_rollback',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_rollback_delta',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_done_rollback',
          ordinal: 0,
          delta: ' buffered',
        },
      },
    },
  });

  const upsert = queries.upsertWithCursor;
  queries.upsertWithCursor = () => {
    throw new Error('write failed');
  };
  try {
    expect(() =>
      partText.transaction(() =>
        publish({
          type: 'conversation.event',
          properties: {
            sessionID: kiloSessionId,
            source: { version: 'v2' },
            event: {
              id: 'evt_rollback_done',
              type: 'session.text.done',
              data: {
                sessionID: kiloSessionId,
                assistantMessageID: 'msg_done_rollback',
                ordinal: 0,
                text: 'Hello buffered!',
              },
            },
          },
        })
      )
    ).toThrow('write failed');
  } finally {
    queries.upsertWithCursor = upsert;
  }
  expect(partText.get('message/msg_done_rollback', 'message')?.properties.message.content).toEqual([
    { type: 'text', text: 'Hello buffered' },
  ]);
});

it('checks the existing row session when message.updated already has a finite created time', async () => {
  const { statements, publish } = await fixture();
  statements.length = 0;
  const stored = publish({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_created',
        sessionID: kiloSessionId,
        role: 'assistant',
        time: { created: 123 },
      },
    },
  });

  expect(stored?.id).toBeGreaterThan(0);
  const entityLookups = statements.filter(
    statement => selectFrom(statement.sql, 'events') && statement.sql.includes('"mutation_cursor"')
  );
  expect(entityLookups).toHaveLength(1);
});

it('does not re-read a written message row to update session cost totals', async () => {
  const { queries, statements, publish } = await fixture();
  const update = (cost: number) => ({
    type: 'conversation.message.updated' as const,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_cost_write',
        type: 'assistant',
        time: { created: 2 },
        cost,
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  publish(update(0.25));
  statements.length = 0;
  publish(update(1));

  const readBacks = statements.filter(
    statement => selectFrom(statement.sql, 'events') && /"events"\."id"\s*=/i.test(statement.sql)
  );
  expect(readBacks).toHaveLength(0);
  expect(queries.getTotalCostMicrodollars(sessionId, kiloSessionId)).toBe(1_000_000);
});

it('batches flushed streamed text updates and keeps the row warm for the next delta', async () => {
  const { queries, partText, statements, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_flush_batch',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  const delta = (text: string) =>
    publish({
      type: 'conversation.event',
      properties: {
        sessionID: kiloSessionId,
        source: { version: 'v2' },
        event: {
          id: `evt_${text}`,
          type: 'session.text.delta',
          data: {
            sessionID: kiloSessionId,
            assistantMessageID: 'msg_flush_batch',
            ordinal: 0,
            delta: text,
          },
        },
      },
    });

  delta(' one');
  statements.length = 0;
  partText.flush();

  const flushInserts = statements.filter(statement => insertInto(statement.sql, 'events'));
  const flushReads = statements.filter(statement => selectFrom(statement.sql, 'events'));
  const flushUpdates = statements.filter(
    statement =>
      /^\s*update\s+"?events"?/i.test(statement.sql.trim()) &&
      /"events"\."id"\s*=/i.test(statement.sql)
  );
  expect(flushInserts).toHaveLength(0);
  expect(flushReads).toHaveLength(0);
  expect(flushUpdates).toHaveLength(1);
  const cursorAfterFlush = queries.getUpdateCursor();
  expect(cursorAfterFlush).toBeGreaterThan(0);

  statements.length = 0;
  const stored = delta(' two');
  expect(stored?.id).toBeGreaterThan(0);
  const deltaReads = statements.filter(statement => selectFrom(statement.sql, 'events'));
  expect(deltaReads).toHaveLength(0);
  expect(partText.get('message/msg_flush_batch', 'message')?.properties.message.content).toEqual([
    { type: 'text', text: 'Hello one two' },
  ]);

  statements.length = 0;
  partText.flush();
  expect(queries.getUpdateCursor()).toBeGreaterThan(cursorAfterFlush);
  expect(
    JSON.parse(queries.findByEntityId('message/msg_flush_batch')?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Hello one two' }] } },
  });
});

it('invalidates a warm buffered row when a full message update replaces it', async () => {
  const { partText, publish } = await fixture();
  const update = (text: string) =>
    publish({
      type: 'conversation.message.updated',
      properties: {
        sessionID: kiloSessionId,
        source: { ...source, session: { ...source.session, id: kiloSessionId } },
        message: {
          id: 'msg_invalidate',
          type: 'assistant',
          time: { created: 2 },
          content: [{ type: 'text', text }],
        },
      },
    });
  update('Hello');
  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_invalidate_1',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_invalidate',
          ordinal: 0,
          delta: ' stale',
        },
      },
    },
  });
  partText.flush();

  update('Replacement');
  publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_invalidate_2',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_invalidate',
          ordinal: 0,
          delta: ' extended',
        },
      },
    },
  });
  partText.flush();

  expect(partText.get('message/msg_invalidate', 'message')?.properties.message.content).toEqual([
    { type: 'text', text: 'Replacement extended' },
  ]);
});

it('reports a buffered native text delta before its text is stored', async () => {
  const { queries, publish } = await fixture();
  publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_native_delta',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Hello' }],
      },
    },
  });
  let buffered = 0;
  const stored = publish(
    {
      type: 'conversation.event',
      properties: {
        sessionID: kiloSessionId,
        source: { version: 'v2' },
        event: {
          id: 'evt_delta',
          type: 'session.text.delta',
          data: {
            sessionID: kiloSessionId,
            assistantMessageID: 'msg_native_delta',
            ordinal: 0,
            delta: ' world',
          },
        },
      },
    },
    false,
    () => {
      buffered += 1;
    }
  );
  expect(buffered).toBe(1);
  expect(stored?.id).toBeGreaterThan(0);
  const row = queries.findByEntityId('message/msg_native_delta');
  expect(JSON.parse(row?.payload ?? 'null')).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Hello' }] } },
  });
});

it.each([
  { update: 'omitted', parentID: undefined },
  { update: 'empty', parentID: '' },
])('keeps the final callback answer when parentID is $update', async ({ parentID }) => {
  const { queries, publish } = await fixture();
  publish(assistantUpdate('msg_assistant_1', 'Earlier activity', userMessageId));
  const initial = publish(assistantUpdate('msg_assistant_2', '', userMessageId));
  const updated = publish(assistantUpdate('msg_assistant_2', 'Final answer', parentID));

  const row = queries.findByEntityId('message/msg_assistant_2');
  expect(updated?.id).toBe(initial?.id);
  expect(JSON.parse(row?.payload ?? 'null')).toMatchObject({
    properties: { parentID: userMessageId },
  });
  const answer = { text: 'Final answer', tools: [] };
  expect(queries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, userMessageId)).toEqual(
    answer
  );
  expect(
    queries.getRecentAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual([{ text: 'Earlier activity', tools: [] }, answer]);
});

it('reads the same final answer by turn or by assistant ID after a mid-turn synthetic message', async () => {
  const { queries, publish } = await fixture();
  const conversationMessage = (message: Record<string, unknown>) => ({
    type: 'conversation.message.updated',
    properties: { sessionID: kiloSessionId, source, message },
  });
  publish(
    conversationMessage({ id: userMessageId, type: 'user', time: { created: 1 }, text: 'Go' })
  );
  publish(assistantUpdate('msg_assistant_1', 'Start Docker in the background.', userMessageId));
  publish(
    conversationMessage({
      id: 'msg_synthetic',
      type: 'synthetic',
      time: { created: 2 },
      text: 'Background task finished.',
    })
  );
  publish(assistantUpdate('msg_assistant_2', 'Final answer', 'msg_synthetic'));
  publish(
    {
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg_assistant_0',
          sessionID: kiloSessionId,
          role: 'assistant',
          parentID: 'msg_older_prompt',
          time: { created: 0 },
        },
      },
    },
    true
  );
  publish(
    {
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_older_answer',
          messageID: 'msg_assistant_0',
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Older answer from hydrated history',
        },
      },
    },
    true
  );

  const answer = { text: 'Final answer', tools: [] };
  expect(queries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, userMessageId)).toEqual(
    answer
  );
  expect(
    queries.getAssistantAnswerMessageIdForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toBe('msg_assistant_2');
  expect(queries.getAssistantAnswerByMessageId(sessionId, 'msg_assistant_2')).toEqual(answer);
  expect(queries.getAssistantAnswerByMessageId(sessionId, userMessageId)).toBeNull();
  expect(queries.getAssistantAnswerByMessageId('workspace_other', 'msg_assistant_2')).toBeNull();
  expect(
    queries.getRecentAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual([{ text: 'Start Docker in the background.', tools: [] }, answer]);
});

it('fills recent activity past removed messages from legacy history', async () => {
  const { queries, publish } = await fixture();
  for (let index = 1; index <= 7; index++) {
    const messageID = `msg_assistant_${index}`;
    publish({
      type: 'message.updated',
      timestamp: new Date(2).toISOString(),
      properties: {
        info: {
          id: messageID,
          role: 'assistant',
          sessionID: kiloSessionId,
          parentID: userMessageId,
          time: { created: 1 },
        },
      },
    });
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: `prt_${index}`,
          messageID,
          sessionID: kiloSessionId,
          type: 'text',
          text: `${index}`,
        },
      },
    });
  }
  for (const index of [3, 6, 7]) {
    queries.insert({
      sessionId,
      executionId: '',
      streamEventType: 'kilocode',
      payload: JSON.stringify({
        event: 'message.removed',
        properties: { sessionID: kiloSessionId, messageID: `msg_assistant_${index}` },
      }),
      timestamp: index === 3 ? 1 : 2,
    });
  }
  expect(
    queries.getRecentAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual(['1', '2', '3', '4', '5'].map(text => ({ text, tools: [] })));
});

it('keeps removed final answers and reads recent activity in one indexed query', async () => {
  const { queries, publish, sqlite, statements } = await fixture();
  for (let index = 1; index <= 7; index++) {
    const messageID = `msg_turn_${index}`;
    publish({
      type: 'message.updated',
      timestamp: new Date(2).toISOString(),
      properties: {
        info: {
          id: messageID,
          role: 'assistant',
          sessionID: kiloSessionId,
          parentID: userMessageId,
          time: { created: 1 },
        },
      },
    });
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: `prt_turn_${index}`,
          messageID,
          sessionID: kiloSessionId,
          type: 'text',
          text: `${index}`,
        },
      },
    });
  }
  queries.insert({
    sessionId,
    executionId: '',
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      event: 'message.removed',
      properties: { sessionID: kiloSessionId, messageID: 'msg_turn_7' },
    }),
    timestamp: 2,
  });

  const expectedFinalAnswer = queries.getAssistantAnswerForUserMessage(
    sessionId,
    kiloSessionId,
    userMessageId
  );
  statements.length = 0;
  const snapshot = queries.getTurnAssistantAnswersForUserMessage(
    sessionId,
    kiloSessionId,
    userMessageId
  );
  expect(snapshot.finalAnswer).toEqual({ text: '7', tools: [] });
  expect(snapshot.finalAnswer).toEqual(expectedFinalAnswer);
  expect(snapshot.recentAnswers).toEqual(
    ['2', '3', '4', '5', '6'].map(text => ({ text, tools: [] }))
  );

  const selects = statements.filter(statement => /^\s*(?:SELECT|WITH)\b/i.test(statement.sql));
  expect(selects.length).toBeLessThanOrEqual(3);
  const answerSelect = selects.find(
    statement =>
      statement.sql.includes("'message.removed'") && statement.sql.includes("'message.updated'")
  );
  expect(answerSelect).toBeDefined();
  expect(answerSelect?.sql).toContain(`json_extract(e.payload, '$.event') = 'message.updated'`);
  expect(answerSelect?.sql).toContain(
    `json_extract(e.payload, '$.event') = 'conversation.message.updated'`
  );
  expect(answerSelect?.sql).not.toMatch(/\bentity_id"?\s+in\s*\(\s*select/i);
  let answerUsesV1Index = false;
  for (const statement of selects) {
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params);
    const details = plan.map(row => String(row.detail));
    expect(details.some(detail => /SCAN\s+(?:events|e)\b/i.test(detail))).toBe(false);
    if (statement === answerSelect) {
      answerUsesV1Index = details.some(detail => detail.includes('idx_events_v1_messages'));
    }
  }
  expect(answerUsesV1Index).toBe(true);
});

it('reads mixed v1 and native turn answers through both partial message indexes', async () => {
  const { queries, publish, sqlite, statements } = await fixture();
  publish({
    type: 'message.updated',
    timestamp: new Date(10).toISOString(),
    properties: {
      info: {
        id: 'msg_turn_v1',
        role: 'assistant',
        sessionID: kiloSessionId,
        parentID: userMessageId,
        time: { created: 1 },
      },
    },
  });
  publish({
    type: 'message.part.updated',
    timestamp: new Date(11).toISOString(),
    properties: {
      part: {
        id: 'prt_turn_v1',
        messageID: 'msg_turn_v1',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'v1 answer',
      },
    },
  });
  publish(assistantUpdate('msg_turn_v2', 'native answer', userMessageId));

  statements.length = 0;
  const snapshot = queries.getTurnAssistantAnswersForUserMessage(
    sessionId,
    kiloSessionId,
    userMessageId
  );
  expect(snapshot).toEqual({
    finalAnswer: { text: 'native answer', tools: [] },
    recentAnswers: [
      { text: 'v1 answer', tools: [] },
      { text: 'native answer', tools: [] },
    ],
  });

  const selects = statements.filter(statement => /^\s*(?:SELECT|WITH)\b/i.test(statement.sql));
  const answerSelect = selects.find(
    statement =>
      statement.sql.includes("'message.removed'") && statement.sql.includes("'message.updated'")
  );
  expect(answerSelect).toBeDefined();
  expect(answerSelect?.sql).not.toMatch(/\bentity_id"?\s+in\s*\(\s*select/i);
  const plan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${answerSelect?.sql}`)
    .all(...(answerSelect?.params ?? []));
  const details = plan.map(row => String(row.detail));
  expect(details.some(detail => /SCAN\s+(?:events|e)\b/i.test(detail))).toBe(false);
  expect(details.some(detail => detail.includes('idx_events_v1_messages'))).toBe(true);
  expect(details.some(detail => detail.includes('idx_events_kilo2_messages'))).toBe(true);
});

it('seeks prompt and per-shape parentID indexes when finding a turn start', async () => {
  const { queries, publish, sqlite, statements } = await fixture();
  publish({
    type: 'message.updated',
    timestamp: new Date(10).toISOString(),
    properties: {
      info: {
        id: 'msg_turn_start_v1',
        role: 'assistant',
        sessionID: kiloSessionId,
        parentID: userMessageId,
        time: { created: 1 },
      },
    },
  });
  publish(assistantUpdate('msg_turn_start_v2', 'native answer', userMessageId));

  statements.length = 0;
  queries.getTurnAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId);

  const turnStart = statements.find(statement => {
    const { sql } = statement;
    return (
      sql.includes('e.entity_id = ?') &&
      sql.includes(`'$.event') = 'message.updated'`) &&
      sql.includes(`'$.event') = 'conversation.message.updated'`)
    );
  });
  expect(turnStart).toBeDefined();
  const details = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${turnStart?.sql}`)
    .all(...(turnStart?.params ?? []))
    .map(row => String((row as { detail: unknown }).detail));
  expect(details.some(detail => detail.includes('events_entity_id_unique'))).toBe(true);
  expect(details.some(detail => detail.includes('idx_events_v1_messages_parent_id'))).toBe(true);
  expect(details.some(detail => detail.includes('idx_events_v1_messages_legacy_parent_id'))).toBe(
    true
  );
  expect(details.some(detail => detail.includes('idx_events_messages_parent_id'))).toBe(true);
  expect(details.some(detail => detail.includes('idx_events_messages_session_id'))).toBe(false);
  expect(details.some(detail => /SCAN\s+(?:events|e)\b/i.test(detail))).toBe(false);
});

it('reconstructs v1 answers through indexed batched queries without N+1 part lookups', async () => {
  const { queries, publish, sqlite, statements } = await fixture();
  for (let index = 1; index <= 5; index++) {
    const messageID = `msg_regression_${index}`;
    const baseTimestamp = index * 10;
    publish({
      type: 'message.updated',
      timestamp: new Date(baseTimestamp).toISOString(),
      properties: {
        info: {
          id: messageID,
          role: 'assistant',
          sessionID: kiloSessionId,
          parentID: userMessageId,
          time: { created: index },
        },
      },
    });
    publish({
      type: 'message.part.updated',
      timestamp: new Date(baseTimestamp + 1).toISOString(),
      properties: {
        part: {
          id: `prt_${index}_a`,
          messageID,
          sessionID: kiloSessionId,
          type: 'text',
          text: `${index}`,
        },
      },
    });
    if (index % 2 === 0) {
      publish({
        type: 'message.part.updated',
        timestamp: new Date(baseTimestamp + 2).toISOString(),
        properties: {
          part: {
            id: `prt_${index}_b`,
            messageID,
            sessionID: kiloSessionId,
            type: 'text',
            text: `${index}!`,
          },
        },
      });
      queries.insert({
        sessionId,
        executionId: '',
        streamEventType: 'kilocode',
        payload: JSON.stringify({
          type: 'message.part.removed',
          event: 'message.part.removed',
          properties: {
            messageID,
            sessionID: kiloSessionId,
            partID: `prt_${index}_a`,
          },
        }),
        timestamp: baseTimestamp + 3,
      });
    }
  }

  statements.length = 0;
  const answers = queries.getRecentAssistantAnswersForUserMessage(
    sessionId,
    kiloSessionId,
    userMessageId
  );
  expect(answers).toEqual([
    { text: '1', tools: [] },
    { text: '2!', tools: [] },
    { text: '3', tools: [] },
    { text: '4!', tools: [] },
    { text: '5', tools: [] },
  ]);

  const selects = statements.filter(statement => /^\s*(?:SELECT|WITH)\b/i.test(statement.sql));
  const partSelects = selects.filter(
    statement =>
      statement.sql.includes('message.part.updated') ||
      statement.sql.includes('message.part.removed')
  );
  expect(partSelects).toHaveLength(1);
  expect(partSelects[0]?.sql).toContain("stream_event_type = 'kilocode'");
  expect(partSelects[0]?.sql).toContain('json_valid(payload)');
  expect(partSelects[0]?.sql).toContain(
    "json_extract(payload, '$.event') = 'message.part.removed'"
  );
  const messageRemovalSelects = selects.filter(statement =>
    statement.sql.includes("'message.removed'")
  );
  expect(messageRemovalSelects.length).toBeGreaterThan(0);
  for (const statement of messageRemovalSelects) {
    expect(statement.sql).toContain("'kilocode'");
    expect(statement.sql).toContain('json_valid(');
    expect(statement.sql).not.toMatch(/stream_event_type"\s*=\s*\?/);
  }
  expect(selects.length).toBeLessThanOrEqual(3);

  for (const statement of selects) {
    const plan = sqlite.prepare(`EXPLAIN QUERY PLAN ${statement.sql}`).all(...statement.params);
    const details = plan.map(row => String(row.detail));
    expect(details.some(detail => /SCAN\s+(?:events|e)\b/i.test(detail))).toBe(false);
    expect(details.some(detail => detail.includes('idx_events_type'))).toBe(false);
    if (statement.sql === partSelects[0]?.sql) {
      expect(details.some(detail => detail.includes('events_entity_id_unique'))).toBe(true);
      expect(details.some(detail => detail.includes('idx_events_kilocode_removals'))).toBe(true);
    }
    if (messageRemovalSelects.some(candidate => candidate.sql === statement.sql)) {
      expect(details.some(detail => detail.includes('idx_events_kilocode_removals'))).toBe(true);
    }
  }
});

it('ignores malformed kilocode payloads across assistant answer reads', async () => {
  const { queries, publish, sqlite } = await fixture();
  const messageID = 'msg_resilient';
  publish({
    type: 'message.updated',
    timestamp: new Date(10).toISOString(),
    properties: {
      info: {
        id: messageID,
        role: 'assistant',
        sessionID: kiloSessionId,
        parentID: userMessageId,
        time: { created: 1 },
      },
    },
  });
  publish({
    type: 'message.part.updated',
    timestamp: new Date(11).toISOString(),
    properties: {
      part: {
        id: 'prt_resilient',
        messageID,
        sessionID: kiloSessionId,
        type: 'text',
        text: 'answer',
      },
    },
  });
  const insertMalformed = sqlite.prepare(
    `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id)
     VALUES ('', ?, 'kilocode', '{', ?, ?)`
  );
  insertMalformed.run(sessionId, 12, 'message/msg_zzz_malformed');
  insertMalformed.run(sessionId, 13, `part/${messageID}/prt_malformed`);
  insertMalformed.run(sessionId, 14, null);

  const answer = { text: 'answer', tools: [] };
  expect(
    queries.getRecentAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual([answer]);
  expect(queries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, userMessageId)).toEqual(
    answer
  );
  expect(queries.getAssistantAnswerByMessageId(sessionId, messageID)).toEqual(answer);
  expect(queries.getAssistantAnswerByMessageId(sessionId, 'msg_zzz_malformed')).toBeNull();
  expect(
    queries.getTurnAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual({ finalAnswer: answer, recentAnswers: [answer] });
});

it('reads legacy partial v1 answers by message id without string session IDs', async () => {
  const { queries } = await fixture();
  const variants = [
    { suffix: 'omitted', info: {} },
    { suffix: 'null', info: { sessionID: null } },
    { suffix: 'number', info: { sessionID: 42 } },
  ];

  for (const [index, variant] of variants.entries()) {
    const messageID = `msg_legacy_${variant.suffix}`;
    const baseTimestamp = 100 + index * 10;
    queries.upsert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      entityId: `message/${messageID}`,
      timestamp: baseTimestamp,
      payload: JSON.stringify({
        type: 'message.updated',
        event: 'message.updated',
        properties: {
          info: {
            id: messageID,
            role: 'assistant',
            parentID: userMessageId,
            time: { created: 1 },
            ...variant.info,
          },
        },
      }),
    });
    queries.upsert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      entityId: `part/${messageID}/prt_a`,
      timestamp: baseTimestamp + 1,
      payload: JSON.stringify({
        event: 'message.part.updated',
        properties: {
          part: { id: 'prt_a', messageID, type: 'text', text: `answer-${variant.suffix}` },
        },
      }),
    });
    queries.upsert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      entityId: `part/${messageID}/prt_b`,
      timestamp: baseTimestamp + 2,
      payload: JSON.stringify({
        event: 'message.part.updated',
        properties: {
          part: { id: 'prt_b', messageID, type: 'text', text: '-removed' },
        },
      }),
    });
    queries.insert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      timestamp: baseTimestamp + 3,
      payload: JSON.stringify({
        event: 'message.part.removed',
        properties: { messageID, partID: 'prt_b' },
      }),
    });

    expect(queries.getAssistantAnswerByMessageId(sessionId, messageID)).toEqual({
      text: `answer-${variant.suffix}`,
      tools: [],
    });
  }
});

it('reads legacy partial v1 turn answers when info.sessionID is omitted or non-string', async () => {
  const { queries } = await fixture();
  const messages = [
    { messageID: 'msg_legacy_a', info: {}, text: 'first' },
    { messageID: 'msg_legacy_b', info: { sessionID: null }, text: 'second' },
    { messageID: 'msg_legacy_c', info: { sessionID: 42 }, text: 'third' },
  ];

  for (const [index, message] of messages.entries()) {
    const baseTimestamp = 200 + index * 10;
    const info: Record<string, unknown> = {
      id: message.messageID,
      role: 'assistant',
      parentID: userMessageId,
      time: { created: 1 },
      ...message.info,
    };
    queries.upsert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      entityId: `message/${message.messageID}`,
      timestamp: baseTimestamp,
      payload: JSON.stringify({
        type: 'message.updated',
        event: 'message.updated',
        properties: { sessionID: kiloSessionId, info },
      }),
    });
    queries.upsert({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      entityId: `part/${message.messageID}/prt_${index}`,
      timestamp: baseTimestamp + 1,
      payload: JSON.stringify({
        event: 'message.part.updated',
        properties: {
          part: {
            id: `prt_${index}`,
            messageID: message.messageID,
            type: 'text',
            text: message.text,
          },
        },
      }),
    });
  }

  const first = { text: 'first', tools: [] };
  const second = { text: 'second', tools: [] };
  const third = { text: 'third', tools: [] };
  expect(queries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, userMessageId)).toEqual(
    third
  );
  expect(
    queries.getRecentAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual([first, second, third]);
  expect(
    queries.getTurnAssistantAnswersForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toEqual({ finalAnswer: third, recentAnswers: [first, second, third] });
});

it('ignores an update from another Kilo session and preserves the existing row', async () => {
  const { queries, publish } = await fixture();
  const entityId = 'message/msg_assistant_2';
  publish(assistantUpdate('msg_assistant_2', 'Other answer', userMessageId, 'ses_other'));
  expect(JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null')).toMatchObject({
    properties: { sessionID: 'ses_other', parentID: userMessageId },
  });

  expect(publish(assistantUpdate('msg_assistant_2', 'Unattributed answer'))).toBeNull();
  const stored = JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null');
  expect(stored).toMatchObject({
    properties: {
      sessionID: 'ses_other',
      parentID: userMessageId,
      message: { content: [{ type: 'text', text: 'Other answer' }] },
    },
  });
  expect(
    queries.getAssistantAnswerForUserMessage(sessionId, kiloSessionId, userMessageId)
  ).toBeNull();

  publish(assistantUpdate('msg_assistant_2', 'Owner update', userMessageId, 'ses_other'));
  const updated = JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null');
  expect(updated).toMatchObject({
    properties: {
      sessionID: 'ses_other',
      parentID: userMessageId,
      message: { content: [{ type: 'text', text: 'Owner update' }] },
    },
  });
});

it('keeps native message updates to the session that wrote them', async () => {
  const { queries, publish } = await fixture();
  const update = (sessionID: string, created: number) => ({
    type: 'message.updated' as const,
    properties: {
      info: {
        id: 'msg_native_owner',
        sessionID,
        role: 'assistant',
        time: { created },
      },
    },
  });
  expect(publish(update(kiloSessionId, 1))).not.toBeNull();
  expect(publish(update('ses_other', 2))).toBeNull();
  const row = queries.findByEntityId('message/msg_native_owner');
  expect(JSON.parse(row?.payload ?? 'null')).toMatchObject({
    properties: { info: { sessionID: kiloSessionId } },
  });
  expect(publish(update(kiloSessionId, 3))).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId('message/msg_native_owner')?.payload ?? 'null')
  ).toMatchObject({
    properties: { info: { sessionID: kiloSessionId, time: { created: 3 } } },
  });
});

it('keeps conversation message updates to the session that wrote them', async () => {
  const { queries, publish } = await fixture();
  publish(assistantUpdate('msg_shared_native', 'Native answer'));
  expect(
    publish(assistantUpdate('msg_shared_native', 'Foreign', undefined, 'ses_other'))
  ).toBeNull();
  expect(
    JSON.parse(queries.findByEntityId('message/msg_shared_native')?.payload ?? 'null')
  ).toMatchObject({
    properties: {
      sessionID: kiloSessionId,
      message: { content: [{ type: 'text', text: 'Native answer' }] },
    },
  });

  publish({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_shared_v1',
        sessionID: kiloSessionId,
        role: 'assistant',
        time: { created: 1 },
      },
    },
  });
  expect(publish(assistantUpdate('msg_shared_v1', 'Foreign', undefined, 'ses_other'))).toBeNull();
  expect(
    JSON.parse(queries.findByEntityId('message/msg_shared_v1')?.payload ?? 'null')
  ).toMatchObject({
    type: 'message.updated',
    properties: { info: { sessionID: kiloSessionId } },
  });

  publish(assistantUpdate('msg_shared_native', 'Owner update'));
  expect(
    JSON.parse(queries.findByEntityId('message/msg_shared_native')?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Owner update' }] } },
  });
});

it('keeps native part updates to the session that wrote them', async () => {
  const { queries, partText, publish } = await fixture();
  publish({
    type: 'message.updated',
    properties: {
      info: {
        id: 'msg_part_owner',
        sessionID: kiloSessionId,
        role: 'assistant',
        time: { created: 1 },
      },
    },
  });
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_part_owner',
        messageID: 'msg_part_owner',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_part_owner',
          messageID: 'msg_part_owner',
          sessionID: 'ses_other',
          type: 'text',
          text: 'Foreign',
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_part_foreign_new',
          messageID: 'msg_part_owner',
          sessionID: 'ses_other',
          type: 'text',
          text: 'Foreign new part',
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_part_owner',
        sessionID: 'ses_other',
        partID: 'prt_part_owner',
        field: 'text',
        delta: ' foreign',
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: 'msg_part_owner',
        sessionID: 'ses_other',
        partID: 'prt_part_owner',
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: 'msg_part_owner',
        sessionID: 'ses_other',
        partID: 'prt_missing',
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.removed',
      properties: { messageID: 'msg_part_owner', sessionID: 'ses_other' },
    })
  ).toBeNull();

  expect(queries.findByEntityId('part/msg_part_owner/prt_part_foreign_new')).toBeNull();
  expect(
    JSON.parse(queries.findByEntityId('part/msg_part_owner/prt_part_owner')?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Hello' } },
  });
  expect(queries.findByEntityId('message/msg_part_owner')).not.toBeNull();

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_part_owner',
          messageID: 'msg_part_owner',
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Hello world',
        },
      },
    })
  ).not.toBeNull();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_part_owner',
        sessionID: kiloSessionId,
        partID: 'prt_part_owner',
        field: 'text',
        delta: ' again',
      },
    })
  ).not.toBeNull();
  expect(partText.get('part/msg_part_owner/prt_part_owner', 'part')?.text).toBe(
    'Hello world again'
  );
});

it('keeps native part writes scoped by the stored parent session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_stored_parent_scope';
  const partId = 'prt_native_stored_parent_scope';
  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: 'ses_other',
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).not.toBeNull();

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'New part',
        },
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/${partId}`)).toBeNull();

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Stored part',
        },
      },
    })
  ).not.toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
      },
    })
  ).toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: 'ses_other', text: 'Stored part' } },
  });
});

it('keeps native part writes scoped by a buffered part session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_native_buffered_part_scope';
  const partId = 'prt_native_buffered_part_scope';
  const partEntityId = `part/${messageId}/${partId}`;
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: 'ses_other',
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Other',
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
      },
    })
  ).toBeNull();

  expect(queries.findByEntityId(partEntityId)).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft');
});

it('keeps native part updates scoped by an existing stored part session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_stored_part_scope';
  const partId = 'prt_native_stored_part_scope';
  const entityId = `part/${messageId}/${partId}`;
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Stored',
        },
      },
    })
  ).not.toBeNull();

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Other',
        },
      },
    })
  ).toBeNull();
  expect(JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null')).toMatchObject({
    properties: { part: { sessionID: 'ses_other', text: 'Stored' } },
  });
});

it('keeps native part deltas scoped by the stored parent session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_delta_stored_parent_scope';
  const partId = 'prt_native_delta_stored_parent_scope';
  publish({
    type: 'message.updated',
    properties: {
      info: {
        id: messageId,
        sessionID: 'ses_other',
        role: 'assistant',
        time: { created: 1 },
      },
    },
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: 'New text',
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/${partId}`)).toBeNull();
});

it('ignores native part deltas over a partial part row from another session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_partial_part_scope';
  const partId = 'prt_native_partial_part_scope';
  const entityId = `part/${messageId}/${partId}`;
  const payload = JSON.stringify({
    type: 'message.part.updated',
    event: 'message.part.updated',
    properties: { part: { id: partId, messageID: messageId, sessionID: 'ses_other' } },
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload,
    timestamp: 1,
    entityId,
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: 'New text',
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(entityId)?.payload).toBe(payload);
});

it('flushes buffered native text before a later non-delta event', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_flush_before_status';
  const partId = 'prt_native_flush_before_status';
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: partId,
        messageID: messageId,
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });
  publish({
    type: 'message.part.delta',
    properties: {
      messageID: messageId,
      sessionID: kiloSessionId,
      partID: partId,
      field: 'text',
      delta: ' world',
    },
  });
  publish({
    type: 'session.status',
    properties: { sessionID: kiloSessionId, status: { type: 'busy' } },
  });

  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { text: 'Hello world' } },
  });
});

it('flushes buffered native text before an unkeyed live event', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_flush_before_live';
  const partId = 'prt_native_flush_before_live';
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: partId,
        messageID: messageId,
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });
  publish({
    type: 'message.part.delta',
    properties: {
      messageID: messageId,
      sessionID: kiloSessionId,
      partID: partId,
      field: 'text',
      delta: ' world',
    },
  });
  expect(
    publish({
      type: 'message.updated',
      properties: { info: {} },
    })?.id
  ).toBe(0);

  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { text: 'Hello world' } },
  });
});

it('does not adopt omitted part text from a buffered part without a sessionID', async () => {
  const { queries, partText, publish } = await fixture();
  const entityId = 'part/msg_unowned_part_text/prt_unowned_text';
  const storedPart = {
    id: 'prt_unowned_text',
    messageID: 'msg_unowned_part_text',
    sessionID: '',
    type: 'text',
    text: 'stored',
  };
  const rowId = queries.upsert({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: { part: storedPart },
    }),
    timestamp: 1,
    entityId,
  });
  partText.set(entityId, {
    kind: 'part',
    rowId,
    sessionId,
    timestamp: 1,
    part: storedPart,
    text: 'unowned draft',
  });

  const stored = publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_unowned_text',
        messageID: 'msg_unowned_part_text',
        sessionID: kiloSessionId,
        type: 'text',
      },
    },
  });
  expect(stored).not.toBeNull();
  const payload = JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null') as {
    properties?: { part?: { text?: unknown } };
  };
  expect(payload.properties?.part?.text).not.toBe('unowned draft');
});

it('adopts omitted native part text from a buffered part in the same session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_part_text_adopted';
  const partId = 'prt_buffered_part_text_adopted';
  const entityId = `part/${messageId}/${partId}`;
  const part = {
    id: partId,
    messageID: messageId,
    sessionID: kiloSessionId,
    type: 'text' as const,
    text: 'Stored text',
  };
  const rowId = queries.upsert({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: { part },
    }),
    timestamp: 1,
    entityId,
  });
  partText.set(entityId, {
    kind: 'part',
    rowId,
    sessionId,
    timestamp: 1,
    part,
    text: 'Buffered text',
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
        },
      },
    })
  ).not.toBeNull();
  expect(JSON.parse(queries.findByEntityId(entityId)?.payload ?? 'null')).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Buffered text' } },
  });
});

it('keeps a conversation message write scoped by an existing part session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_conversation_part_scope';
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_conversation_part_scope',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Part',
        },
      },
    })
  ).not.toBeNull();

  expect(publish(assistantUpdate(messageId, 'Other', undefined, kiloSessionId))).toBeNull();
  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
  expect(publish(assistantUpdate(messageId, 'Same', undefined, 'ses_other'))).not.toBeNull();
});

it('keeps a conversation message write scoped by a buffered part session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_conversation_buffered_part_scope';
  const partEntityId = `part/${messageId}/prt_conversation_buffered_scope`;
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: 'prt_conversation_buffered_scope',
      messageID: messageId,
      sessionID: 'ses_other',
      type: 'text',
    },
    text: 'Draft',
  });

  expect(publish(assistantUpdate(messageId, 'Other', undefined, kiloSessionId))).toBeNull();
  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft');
});

it('ignores buffered-message updates from another Kilo session without flushing the buffered row', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_owner_paths';
  const ownerSessionId = 'ses_other';
  const bufferedMessage = {
    kind: 'message' as const,
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: ownerSessionId,
      source: {
        ...source,
        version: 'v2' as const,
        session: { ...source.session, id: ownerSessionId },
      },
      message: {
        id: messageId,
        type: 'assistant' as const,
        time: { created: 2, completed: 3 },
        content: [{ type: 'text' as const, text: 'Owner draft' }],
      },
    },
  };
  const setBufferedMessage = () => partText.set(`message/${messageId}`, bufferedMessage);
  const expectOwnerBuffered = () => {
    expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
    expect(partText.get(`message/${messageId}`, 'message')?.properties.sessionID).toBe(
      ownerSessionId
    );
  };

  setBufferedMessage();
  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).toBeNull();
  expectOwnerBuffered();

  setBufferedMessage();
  expect(
    publish({
      type: 'conversation.message.updated',
      properties: assistantUpdate(messageId, 'Foreign', undefined, kiloSessionId).properties,
    })
  ).toBeNull();
  expectOwnerBuffered();

  setBufferedMessage();
  expect(
    publish({
      type: 'message.removed',
      properties: { messageID: messageId, sessionID: kiloSessionId },
    })
  ).toBeNull();
  expectOwnerBuffered();
});

it('ignores native part updates when the message is only buffered for another session', async () => {
  const { queries, partText, publish } = await fixture();
  const parentId = 'msg_buffered_owner';
  const ownerSessionId = 'ses_other';
  partText.set(`message/${parentId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: ownerSessionId,
      source: {
        ...source,
        version: 'v2' as const,
        session: { ...source.session, id: ownerSessionId },
      },
      message: {
        id: parentId,
        type: 'assistant',
        time: { created: 2, completed: 3 },
        content: [{ type: 'text', text: 'Owner draft' }],
      },
    },
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_buffered_foreign',
          messageID: parentId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Foreign part',
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: parentId,
        sessionID: kiloSessionId,
        partID: 'prt_buffered_foreign',
        field: 'text',
        delta: ' more',
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: parentId,
        sessionID: kiloSessionId,
        partID: 'prt_buffered_foreign',
      },
    })
  ).toBeNull();

  expect(queries.findByEntityId(`part/${parentId}/prt_buffered_foreign`)).toBeNull();
  expect(queries.findByEntityId(`message/${parentId}`)).toBeNull();
  expect(partText.get(`message/${parentId}`, 'message')?.properties.sessionID).toBe(ownerSessionId);
});

it('checks the buffered parent session before appending to a buffered part', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_part_parent_scope';
  const partEntityId = `part/${messageId}/prt_buffered_part_parent_scope`;
  partText.set(`message/${messageId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: 'ses_other',
      source: { ...source, version: 'v2', session: { ...source.session, id: 'ses_other' } },
      message: {
        id: messageId,
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'Other draft' }],
      },
    },
  });
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 2,
    sessionId,
    timestamp: 1,
    part: {
      id: 'prt_buffered_part_parent_scope',
      messageID: messageId,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: 'prt_buffered_part_parent_scope',
        field: 'text',
        delta: ' more',
      },
    })
  ).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft');
  expect(queries.findByEntityId(partEntityId)).toBeNull();
});

it('checks the stored parent session before appending to a buffered part', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_part_stored_parent_scope';
  const partId = 'prt_buffered_part_stored_parent_scope';
  const partEntityId = `part/${messageId}/${partId}`;
  publish({
    type: 'message.updated',
    properties: {
      info: {
        id: messageId,
        sessionID: 'ses_other',
        role: 'assistant',
        time: { created: 1 },
      },
    },
  });
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    })
  ).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft');
  expect(queries.findByEntityId(partEntityId)).toBeNull();
});

it('checks the stored part session before appending to a buffered part', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_part_stored_row_scope';
  const partId = 'prt_buffered_part_stored_row_scope';
  const partEntityId = `part/${messageId}/${partId}`;
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: partId,
        messageID: messageId,
        sessionID: 'ses_other',
        type: 'text',
        text: 'Stored',
      },
    },
  });
  const storedPayload = queries.findByEntityId(partEntityId)?.payload;
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    })
  ).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft');
  expect(queries.findByEntityId(partEntityId)?.payload).toBe(storedPayload);
});

it('allows a conversation message update scoped by its stored message session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_conversation_stored_parent_allowed';
  expect(publish(assistantUpdate(messageId, 'Initial'))).not.toBeNull();
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_conversation_stored_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Stored sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_conversation_stored_sibling`,
  });

  expect(publish(assistantUpdate(messageId, 'Updated'))).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`message/${messageId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Updated' }] } },
  });
});

it('allows a conversation message update scoped by its buffered message session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_conversation_buffered_parent_allowed';
  partText.set(`message/${messageId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: messageId,
        type: 'assistant',
        time: { created: 1 },
        content: [{ type: 'text', text: 'Buffered' }],
      },
    },
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_conversation_buffered_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Buffered sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_conversation_buffered_sibling`,
  });

  expect(publish(assistantUpdate(messageId, 'Updated'))).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`message/${messageId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { message: { content: [{ type: 'text', text: 'Updated' }] } },
  });
});

it('allows a native message update scoped by its stored message session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_stored_parent_allowed';
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.updated',
      event: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    }),
    timestamp: 1,
    entityId: `message/${messageId}`,
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_stored_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Stored sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_stored_sibling`,
  });

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 2 },
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`message/${messageId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { info: { sessionID: kiloSessionId, time: { created: 2 } } },
  });
});

it('allows a native message update scoped by its buffered message session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_native_buffered_parent_allowed';
  partText.set(`message/${messageId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: messageId,
        type: 'assistant',
        time: { created: 1 },
        content: [{ type: 'text', text: 'Buffered' }],
      },
    },
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_buffered_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Buffered sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_buffered_sibling`,
  });

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 2 },
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`message/${messageId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { info: { sessionID: kiloSessionId, time: { created: 2 } } },
  });
});

it('allows a native part update scoped by its buffered parent message session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_native_part_buffered_parent_allowed';
  const partId = 'prt_native_part_buffered_parent_allowed';
  partText.set(`message/${messageId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: messageId,
        type: 'assistant',
        time: { created: 1 },
        content: [],
      },
    },
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_part_buffered_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Other sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_part_buffered_sibling`,
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Allowed',
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Allowed' } },
  });
});

it('allows a native part update scoped by its stored parent message session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_part_stored_parent_allowed';
  const partId = 'prt_native_part_stored_parent_allowed';
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.updated',
      event: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    }),
    timestamp: 1,
    entityId: `message/${messageId}`,
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_part_stored_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Other sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_part_stored_sibling`,
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Allowed',
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Allowed' } },
  });
});

it('allows a native part update scoped by its buffered part session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_native_part_buffered_part_allowed';
  const partId = 'prt_native_part_buffered_part_allowed';
  partText.set(`part/${messageId}/${partId}`, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_part_buffered_part_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Other sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_part_buffered_part_sibling`,
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Allowed',
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Allowed' } },
  });
});

it('allows a native part update scoped by its stored part session', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_native_part_stored_part_allowed';
  const partId = 'prt_native_part_stored_part_allowed';
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Stored',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/${partId}`,
  });
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_native_part_stored_part_sibling',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Other sibling',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_native_part_stored_part_sibling`,
  });

  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: partId,
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'Allowed',
        },
      },
    })
  ).not.toBeNull();
  expect(
    JSON.parse(queries.findByEntityId(`part/${messageId}/${partId}`)?.payload ?? 'null')
  ).toMatchObject({
    properties: { part: { sessionID: kiloSessionId, text: 'Allowed' } },
  });
});

it('allows a native part delta when an owner scopes the message despite a foreign sibling', async () => {
  const { queries, partText, publish } = await fixture();
  const storeMessage = (messageId: string) =>
    queries.upsertWithCursor({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      payload: JSON.stringify({
        type: 'message.updated',
        event: 'message.updated',
        properties: {
          info: {
            id: messageId,
            sessionID: kiloSessionId,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      }),
      timestamp: 1,
      entityId: `message/${messageId}`,
    });
  const storePart = (messageId: string, partId: string, sessionID: string) =>
    queries.upsertWithCursor({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      payload: JSON.stringify({
        type: 'message.part.updated',
        event: 'message.part.updated',
        properties: {
          part: { id: partId, messageID: messageId, sessionID, type: 'text', text: 'Stored' },
        },
      }),
      timestamp: 1,
      entityId: `part/${messageId}/${partId}`,
    });
  const sendDelta = (messageId: string, partId: string) =>
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    });

  const storedParent = 'msg_delta_owner_stored_parent';
  storeMessage(storedParent);
  storePart(storedParent, 'prt_delta_owner_foreign_stored_parent', 'ses_other');
  expect(sendDelta(storedParent, 'prt_delta_owner_new_stored_parent')).not.toBeNull();

  const bufferedParent = 'msg_delta_owner_buffered_parent';
  partText.set(`message/${bufferedParent}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: bufferedParent,
        type: 'assistant',
        time: { created: 1 },
        content: [],
      },
    },
  });
  storePart(bufferedParent, 'prt_delta_owner_foreign_buffered_parent', 'ses_other');
  expect(sendDelta(bufferedParent, 'prt_delta_owner_new_buffered_parent')).not.toBeNull();

  const storedPart = 'msg_delta_owner_stored_part';
  storePart(storedPart, 'prt_delta_owner_target', kiloSessionId);
  storePart(storedPart, 'prt_delta_owner_foreign_stored_part', 'ses_other');
  expect(sendDelta(storedPart, 'prt_delta_owner_target')).not.toBeNull();
});

it('allows a native part removal when an owner scopes the message despite a foreign sibling', async () => {
  const { queries, partText, publish } = await fixture();
  const storeMessage = (messageId: string) =>
    queries.upsertWithCursor({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      payload: JSON.stringify({
        type: 'message.updated',
        event: 'message.updated',
        properties: {
          info: {
            id: messageId,
            sessionID: kiloSessionId,
            role: 'assistant',
            time: { created: 1 },
          },
        },
      }),
      timestamp: 1,
      entityId: `message/${messageId}`,
    });
  const storePart = (messageId: string, partId: string, sessionID: string) =>
    queries.upsertWithCursor({
      executionId: '',
      sessionId,
      streamEventType: 'kilocode',
      payload: JSON.stringify({
        type: 'message.part.updated',
        event: 'message.part.updated',
        properties: {
          part: { id: partId, messageID: messageId, sessionID, type: 'text', text: 'Stored' },
        },
      }),
      timestamp: 1,
      entityId: `part/${messageId}/${partId}`,
    });
  const sendRemoval = (messageId: string, partId: string) =>
    publish({
      type: 'message.part.removed',
      properties: { messageID: messageId, sessionID: kiloSessionId, partID: partId },
    });

  const storedParent = 'msg_removal_owner_stored_parent';
  storeMessage(storedParent);
  storePart(storedParent, 'prt_removal_owner_foreign_stored_parent', 'ses_other');
  expect(sendRemoval(storedParent, 'prt_removal_owner_missing_stored_parent')).not.toBeNull();

  const bufferedParent = 'msg_removal_owner_buffered_parent';
  partText.set(`message/${bufferedParent}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: bufferedParent,
        type: 'assistant',
        time: { created: 1 },
        content: [],
      },
    },
  });
  storePart(bufferedParent, 'prt_removal_owner_foreign_buffered_parent', 'ses_other');
  expect(sendRemoval(bufferedParent, 'prt_removal_owner_missing_buffered_parent')).not.toBeNull();

  const storedPart = 'msg_removal_owner_stored_part';
  storePart(storedPart, 'prt_removal_owner_target', kiloSessionId);
  storePart(storedPart, 'prt_removal_owner_foreign_stored_part', 'ses_other');
  expect(sendRemoval(storedPart, 'prt_removal_owner_target')).not.toBeNull();

  const bufferedPart = 'msg_removal_owner_buffered_part';
  partText.set(`part/${bufferedPart}/prt_removal_owner_buffered_target`, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: 'prt_removal_owner_buffered_target',
      messageID: bufferedPart,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });
  storePart(bufferedPart, 'prt_removal_owner_foreign_buffered_part', 'ses_other');
  expect(sendRemoval(bufferedPart, 'prt_removal_owner_buffered_target')).not.toBeNull();
});

it('reads stored part session ids from payloads without an event name', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_type_only_part_scope';
  queries.upsertWithCursor({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_type_only',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Stored',
        },
      },
    }),
    timestamp: 1,
    entityId: `part/${messageId}/prt_type_only`,
  });

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
});

it('ignores a native part delta when the buffered part belongs to another session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_native_delta_buffered_part_other';
  const partId = 'prt_native_delta_buffered_part_other';
  const partEntityId = `part/${messageId}/${partId}`;
  partText.set(`message/${messageId}`, {
    kind: 'message',
    rowId: 1,
    sessionId,
    timestamp: 1,
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, version: 'v2' },
      message: {
        id: messageId,
        type: 'assistant',
        time: { created: 1 },
        content: [],
      },
    },
  });
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 2,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: 'ses_other',
      type: 'text',
    },
    text: 'Other draft',
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    })
  ).toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Other draft');
  expect(queries.findByEntityId(partEntityId)).toBeNull();
});

it('allows a native part delta on a buffered part when a foreign sibling exists', async () => {
  const { partText, publish } = await fixture();
  const messageId = 'msg_native_delta_buffered_sibling_allowed';
  const partId = 'prt_native_delta_buffered_sibling_allowed';
  const partEntityId = `part/${messageId}/${partId}`;
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_native_delta_foreign_sibling',
        messageID: messageId,
        sessionID: 'ses_other',
        type: 'text',
        text: 'Foreign sibling',
      },
    },
  });
  partText.set(partEntityId, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: partId,
      messageID: messageId,
      sessionID: kiloSessionId,
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    })
  ).not.toBeNull();
  expect(partText.get(partEntityId, 'part')?.text).toBe('Draft more');
});

it('keeps a message update scoped by a stored removal owner', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_stored_removal_owner';
  queries.upsert({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.removed',
      event: 'message.removed',
      properties: { messageID: messageId, sessionID: 'ses_other' },
    }),
    timestamp: 1,
    entityId: `message/${messageId}`,
  });

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: 'ses_other',
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).not.toBeNull();
});

it('ignores message-level writes and new parts when only a part from another session exists', async () => {
  const { queries, publish } = await fixture();
  const messageId = 'msg_part_only_owner';
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_part_only_foreign',
          messageID: messageId,
          sessionID: 'ses_other',
          type: 'text',
          text: 'Foreign',
        },
      },
    })
  ).not.toBeNull();

  const messageUpdate = (sessionID: string) => ({
    type: 'message.updated' as const,
    properties: {
      info: {
        id: messageId,
        sessionID,
        role: 'assistant',
        time: { created: 1 },
      },
    },
  });
  expect(publish(messageUpdate(kiloSessionId))).toBeNull();
  expect(
    publish({
      type: 'message.removed',
      properties: { messageID: messageId, sessionID: kiloSessionId },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_owner_new',
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'New',
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: 'prt_owner_delta',
        field: 'text',
        delta: 'New',
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: 'prt_owner_missing',
      },
    })
  ).toBeNull();

  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_owner_new`)).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_owner_delta`)).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_owner_missing`)).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_part_only_foreign`)).not.toBeNull();
  expect(publish(messageUpdate('ses_other'))).not.toBeNull();
});

it('ignores message-level writes and new parts when only a buffered part belongs to another session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_part_only';
  partText.set(`part/${messageId}/prt_buffered_foreign`, {
    kind: 'part',
    rowId: 1,
    sessionId,
    timestamp: 1,
    part: {
      id: 'prt_buffered_foreign',
      messageID: messageId,
      sessionID: 'ses_other',
      type: 'text',
    },
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.removed',
      properties: { messageID: messageId, sessionID: kiloSessionId },
    })
  ).toBeNull();
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_buffered_owner_new',
          messageID: messageId,
          sessionID: kiloSessionId,
          type: 'text',
          text: 'New',
        },
      },
    })
  ).toBeNull();

  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_buffered_owner_new`)).toBeNull();
  expect(partText.get(`part/${messageId}/prt_buffered_foreign`, 'part')?.text).toBe('Draft');
});

it('ignores a native part removal when only a buffered sibling part belongs to another session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_buffered_sibling_removal';
  const bufferedEntityId = `part/${messageId}/prt_buffered_sibling_foreign`;
  const foreignPart = {
    id: 'prt_buffered_sibling_foreign',
    messageID: messageId,
    sessionID: 'ses_other',
    type: 'text' as const,
  };
  const rowId = queries.upsert({
    executionId: '',
    sessionId,
    streamEventType: 'kilocode',
    payload: JSON.stringify({
      type: 'message.part.updated',
      event: 'message.part.updated',
      properties: { part: foreignPart },
    }),
    timestamp: 1,
    entityId: bufferedEntityId,
  });
  partText.set(bufferedEntityId, {
    kind: 'part',
    rowId,
    sessionId,
    timestamp: 1,
    part: foreignPart,
    text: 'Draft',
  });

  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: messageId,
        sessionID: kiloSessionId,
        partID: 'prt_buffered_sibling_missing',
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`part/${messageId}/prt_buffered_sibling_missing`)).toBeNull();
  expect(partText.get(bufferedEntityId, 'part')?.text).toBe('Draft');
});

it('ignores message-level writes when only a warm buffered part belongs to another session', async () => {
  const { queries, partText, publish } = await fixture();
  const messageId = 'msg_warm_buffered_sibling_foreign';
  const partId = 'prt_warm_buffered_sibling_foreign';
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: partId,
        messageID: messageId,
        sessionID: 'ses_other',
        type: 'text',
        text: 'Stored',
      },
    },
  });
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: messageId,
        sessionID: 'ses_other',
        partID: partId,
        field: 'text',
        delta: ' more',
      },
    })
  ).not.toBeNull();
  partText.flush();
  expect(partText.get(`part/${messageId}/${partId}`, 'part')?.text).toBe('Stored more');

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: messageId,
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`message/${messageId}`)).toBeNull();
});

it('ignores buffered parts under another message when checking message ownership', async () => {
  const { queries, publish } = await fixture();
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_other_owner',
        messageID: 'msg_owner_scope_longer',
        sessionID: 'ses_other',
        type: 'text',
        text: 'Other',
      },
    },
  });
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_owner_scope_longer',
        sessionID: 'ses_other',
        partID: 'prt_other_owner',
        field: 'text',
        delta: ' draft',
      },
    })
  ).not.toBeNull();

  expect(
    publish({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg_owner_scope',
          sessionID: kiloSessionId,
          role: 'assistant',
          time: { created: 1 },
        },
      },
    })
  ).not.toBeNull();
  expect(queries.findByEntityId('message/msg_owner_scope')).not.toBeNull();
});

it.each([
  { order: 'start time', laterRowStartedAt: 100, expectedAttempt: 'attempt-a-first' },
  {
    order: 'row ID on a start time tie',
    laterRowStartedAt: 200,
    expectedAttempt: 'attempt-a-last',
  },
])(
  'reads only the requested message’s latest preparation attempt and steps by $order',
  async ({ laterRowStartedAt, expectedAttempt }) => {
    const { queries } = await fixture();
    const messageA = 'msg_a';
    const messageB = 'msg_b';
    const attempts = [
      { attemptId: 'attempt-a-first', triggerMessageId: messageA, startedAt: 200, outputAt: 210 },
      { attemptId: 'attempt-b', triggerMessageId: messageB, startedAt: 300, outputAt: 310 },
      {
        attemptId: 'attempt-a-last',
        triggerMessageId: messageA,
        startedAt: laterRowStartedAt,
        outputAt: 320,
      },
    ];
    for (const { attemptId, triggerMessageId, startedAt, outputAt } of attempts) {
      const common = {
        version: 2,
        attemptId,
        triggerMessageId,
        step: 'workspace_setup',
        message: 'Preparing environment',
      } as const;
      const events: PreparingEventDataV2[] = [
        { ...common, action: 'attempt_started', revision: 1, timestamp: startedAt },
        {
          ...common,
          action: 'step_started',
          stepId: 'setup-command',
          kind: 'setup_command',
          label: 'Setup command',
          revision: 2,
          timestamp: startedAt + 1,
        },
        {
          ...common,
          action: 'step_output',
          stepId: 'setup-command',
          output: `Output from ${attemptId}`,
          revision: 3,
          timestamp: outputAt,
        },
      ];
      for (const event of events) {
        expect(
          materializePreparationEvent(
            queries,
            { session_id: sessionId, execution_id: '', timestamp: event.timestamp },
            event
          )
        ).toBe(true);
      }
    }

    expect(readLatestPreparationAttemptForMessage(queries, messageA)).toMatchObject({
      id: expectedAttempt,
      triggerMessageId: messageA,
      steps: [{ id: 'setup-command', outputTail: `Output from ${expectedAttempt}` }],
    });
    expect(readLatestPreparationAttemptForMessage(queries, 'msg_unknown')).toBeNull();
  }
);

it('rejects oversized Kilo v2 message updates by exact UTF-8 bytes without persisting', async () => {
  const { queries, statements, publish } = await fixture();
  statements.length = 0;
  const oversizedText = publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_oversized_utf8',
        type: 'assistant',
        time: { created: 2 },
        content: [{ type: 'text', text: 'é'.repeat(MAX_INGEST_EVENT_BYTES / 2) }],
      },
    },
  });
  expect(oversizedText).toBeNull();
  expect(queries.findByEntityId('message/msg_oversized_utf8')).toBeNull();

  const oversizedInline = publish({
    type: 'conversation.message.updated',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      message: {
        id: 'msg_oversized_inline',
        type: 'assistant',
        time: { created: 2 },
        files: [
          {
            mime: 'image/png',
            name: 'inline.png',
            source: { type: 'inline' },
            data: 'a'.repeat(MAX_INGEST_EVENT_BYTES),
          },
        ],
        passthrough: 'x'.repeat(MAX_INGEST_EVENT_BYTES),
      },
    },
  });
  expect(oversizedInline).toBeNull();
  expect(queries.findByEntityId('message/msg_oversized_inline')).toBeNull();
  expect(statements.filter(statement => insertInto(statement.sql, 'events'))).toHaveLength(0);
});

it('rejects oversized conversation source, live event, and identifiers but keeps healthy siblings', async () => {
  const { queries, publish } = await fixture();
  expect(
    publish({
      type: 'conversation.source',
      properties: {
        sessionID: kiloSessionId,
        source: {
          ...source,
          session: { ...source.session, title: 'a'.repeat(MAX_INGEST_EVENT_BYTES) },
        },
      },
    })
  ).toBeNull();
  expect(queries.findByEntityId(`conversation-source/${kiloSessionId}`)).toBeNull();

  expect(
    publish({
      type: 'conversation.event',
      properties: {
        sessionID: kiloSessionId,
        source: { version: 'v2' },
        event: {
          id: 'evt_oversized_live',
          type: 'session.status',
          data: { sessionID: kiloSessionId, padding: 'a'.repeat(MAX_INGEST_EVENT_BYTES) },
        },
      },
    })
  ).toBeNull();

  const longSessionId = `ses_${'a'.repeat(KILO2_IDENTIFIER_MAX_LENGTH)}`;
  expect(
    publish({
      type: 'conversation.source',
      properties: {
        sessionID: longSessionId,
        source: {
          ...source,
          session: { ...source.session, id: longSessionId },
        },
      },
    })
  ).toBeNull();
  const longMessageId = `msg_${'a'.repeat(KILO2_IDENTIFIER_MAX_LENGTH)}`;
  expect(publish(assistantUpdate(longMessageId, 'text'))).toBeNull();
  expect(queries.findByEntityId(`message/${longMessageId}`)).toBeNull();

  const sourceStored = publish({
    type: 'conversation.source',
    properties: {
      sessionID: kiloSessionId,
      source: { ...source, session: { ...source.session, id: kiloSessionId } },
      extra: 'ignored',
    },
  });
  expect(sourceStored).not.toBeNull();
  expect(sourceStored!.payload).not.toContain('"extra"');

  const messageStored = publish({
    ...assistantUpdate('msg_extra_fields', 'hello'),
    properties: {
      ...assistantUpdate('msg_extra_fields', 'hello').properties,
      extra: 'ignored',
    },
  });
  expect(messageStored).not.toBeNull();
  expect(messageStored!.payload).not.toContain('"extra"');

  const liveStored = publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      extra: 'ignored',
      event: {
        id: 'evt_healthy_live',
        type: 'session.status',
        data: { sessionID: kiloSessionId },
        extraEvent: 'ignored',
      },
    },
  });
  expect(liveStored).not.toBeNull();
  expect(liveStored!.payload).not.toContain('"extra"');
  expect(liveStored!.payload).not.toContain('"extraEvent"');
});

it('serializes a live-only native event once without building a persisted payload', async () => {
  const { statements, publish } = await fixture();
  statements.length = 0;
  const event = {
    type: 'session.progress',
    properties: { sessionID: kiloSessionId, value: 'live' },
  };
  const expected = JSON.stringify({
    type: event.type,
    event: event.type,
    properties: event.properties,
  });
  const { result, count } = countEnvelopeSerializations(() => publish(event));
  expect(result).not.toBeNull();
  expect(result!.id).toBe(0);
  expect(result!.payload).toBe(expected);
  expect(count).toBe(1);
  expect(statements).toEqual([]);
});

it('serializes native live and persisted payloads at most once each', async () => {
  const { queries, statements, publish } = await fixture();
  statements.length = 0;
  const event = {
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_work_count',
        messageID: 'msg_work_count',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'hello',
        snapshot: 'large snapshot',
      },
    },
  };
  const expectedLive = JSON.stringify({
    type: event.type,
    event: event.type,
    properties: event.properties,
  });
  const { result, count } = countEnvelopeSerializations(() => publish(event));
  expect(result).not.toBeNull();
  expect(result!.payload).toBe(expectedLive);
  expect(count).toBe(2);
  const stored = JSON.parse(queries.findByEntityId('part/msg_work_count/prt_work_count')!.payload);
  expect(stored.properties.part).toMatchObject({ id: 'prt_work_count', text: 'hello' });
  expect(stored.properties.part.snapshot).toBeUndefined();
});

it('invalidates the cached live payload when session normalization rewrites properties', async () => {
  const { publish } = await fixture();
  const result = publish({
    type: 'session.created',
    properties: {
      info: {
        id: kiloSessionId,
        parentID: kiloSessionId,
        title: 'child',
        time: { created: 1 },
      },
    },
  });
  expect(result).not.toBeNull();
  const live = JSON.parse(result!.payload);
  expect(live.type).toBe('session.created');
  expect(live.properties.info.id).toBe(kiloSessionId);
  expect(live.properties.info.parentID).toBeUndefined();
});

it('stops accumulated Kilo v2 deltas and .done updates at the byte limit without mutating state', async () => {
  const { queries, partText, publish } = await fixture();
  const baseText = 'a'.repeat(MAX_INGEST_EVENT_BYTES - 4096);
  const baseUpdate = assistantUpdate('msg_delta_cap', baseText);
  expect(
    publish({
      ...baseUpdate,
      properties: {
        ...baseUpdate.properties,
        message: { ...baseUpdate.properties.message, time: { created: 2 } },
      },
    })
  ).not.toBeNull();
  const beforeCursor = queries.getUpdateCursor();

  expect(
    publish({
      type: 'conversation.event',
      properties: {
        sessionID: kiloSessionId,
        source: { version: 'v2' },
        event: {
          id: 'evt_delta_oversized',
          type: 'session.text.delta',
          data: {
            sessionID: kiloSessionId,
            assistantMessageID: 'msg_delta_cap',
            ordinal: 0,
            delta: 'b'.repeat(8192),
          },
        },
      },
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  const storedMessage = JSON.stringify(queries.findByEntityId('message/msg_delta_cap'));
  expect(storedMessage).toContain(baseText);
  expect(storedMessage).not.toContain('bbbb');

  expect(
    publish({
      type: 'conversation.event',
      properties: {
        sessionID: kiloSessionId,
        source: { version: 'v2' },
        event: {
          id: 'evt_done_oversized',
          type: 'session.text.done',
          data: {
            sessionID: kiloSessionId,
            assistantMessageID: 'msg_delta_cap',
            ordinal: 0,
            text: 'a'.repeat(MAX_INGEST_EVENT_BYTES),
          },
        },
      },
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  expect(partText.get('message/msg_delta_cap', 'message')).toBeUndefined();

  const healthy = publish({
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_delta_healthy',
        type: 'session.text.delta',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: 'msg_delta_cap',
          ordinal: 0,
          delta: '!',
        },
      },
    },
  });
  expect(healthy).not.toBeNull();
  expect(partText.get('message/msg_delta_cap', 'message')?.properties.message.content).toEqual([
    { type: 'text', text: `${baseText}!` },
  ]);
});

it('stops accumulated v1 part deltas at the byte limit without advancing the cursor', async () => {
  const { queries, publish } = await fixture();
  const baseText = 'a'.repeat(MAX_INGEST_EVENT_BYTES - 4096);
  expect(
    publish({
      type: 'message.part.updated',
      properties: {
        part: {
          id: 'prt_delta_cap',
          messageID: 'msg_v1_delta_cap',
          sessionID: kiloSessionId,
          type: 'text',
          text: baseText,
        },
      },
    })
  ).not.toBeNull();
  const beforeCursor = queries.getUpdateCursor();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_v1_delta_cap',
        sessionID: kiloSessionId,
        partID: 'prt_delta_cap',
        field: 'text',
        delta: 'b'.repeat(8192),
      },
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  const storedPart = JSON.stringify(queries.findByEntityId('part/msg_v1_delta_cap/prt_delta_cap'));
  expect(storedPart).toContain(baseText);
  expect(storedPart).not.toContain('bbbb');

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_v1_delta_cap',
        sessionID: kiloSessionId,
        partID: 'prt_delta_cap',
        field: 'text',
        delta: '!',
      },
    })
  ).not.toBeNull();
});

it('updates buffered v1 part text, timestamp, cursor, and live payload on an accepted delta', async () => {
  const { queries, partText, publish } = await fixture();
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_buffered_behavior',
        messageID: 'msg_buffered_behavior',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'Hello',
      },
    },
  });
  const beforeCursor = queries.getUpdateCursor();
  const timestamp = '2027-01-01T00:00:01.000Z';
  const properties = {
    messageID: 'msg_buffered_behavior',
    sessionID: kiloSessionId,
    partID: 'prt_buffered_behavior',
    field: 'text' as const,
    delta: ' world',
  };
  let buffered = 0;
  const stored = publish({ type: 'message.part.delta', timestamp, properties }, false, () => {
    buffered += 1;
  });

  expect(buffered).toBe(1);
  expect(stored?.id).toBeGreaterThan(0);
  expect(stored?.mutation_cursor).toBe(queries.getUpdateCursor());
  expect(stored?.mutation_cursor).toBeGreaterThan(beforeCursor);
  expect(stored?.timestamp).toBe(Date.parse(timestamp));
  expect(stored?.payload).toBe(
    JSON.stringify({ type: 'message.part.delta', event: 'message.part.delta', properties })
  );
  const row = partText.get('part/msg_buffered_behavior/prt_buffered_behavior', 'part');
  expect(row?.text).toBe('Hello world');
  expect(row?.timestamp).toBe(Date.parse(timestamp));
});

it('enforces the exact v1 part cap with escapes and a surrogate pair split across deltas', async () => {
  const { queries, partText, publish } = await fixture();
  const part = {
    id: 'prt_exact_limit',
    messageID: 'msg_exact_limit',
    sessionID: kiloSessionId,
    type: 'text',
  };
  const payloadBytes = (text: string) =>
    new TextEncoder().encode(
      JSON.stringify(
        slimPersistedKilocodeEvent({
          type: 'message.part.updated',
          event: 'message.part.updated',
          properties: { part: { ...part, text } },
        })
      )
    ).byteLength;
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);
  const special = 'é"\n\\';
  const filler = 'a'.repeat(
    MAX_INGEST_EVENT_BYTES -
      (payloadBytes('') - 2) -
      jsonStringUtf8ByteLength(`${high}${low}${special}`)
  );
  const baseText = `${filler}${high}`;
  const nextText = `${filler}${high}${low}${special}`;
  expect(payloadBytes(nextText)).toBe(MAX_INGEST_EVENT_BYTES);

  expect(
    publish({
      type: 'message.part.updated',
      properties: { part: { ...part, text: baseText } },
    })
  ).not.toBeNull();

  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_exact_limit',
        sessionID: kiloSessionId,
        partID: 'prt_exact_limit',
        field: 'text',
        delta: `${low}${special}`,
      },
    })
  ).not.toBeNull();
  expect(partText.get('part/msg_exact_limit/prt_exact_limit', 'part')?.text).toBe(nextText);

  const beforeCursor = queries.getUpdateCursor();
  expect(
    publish({
      type: 'message.part.delta',
      properties: {
        messageID: 'msg_exact_limit',
        sessionID: kiloSessionId,
        partID: 'prt_exact_limit',
        field: 'text',
        delta: 'x',
      },
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  expect(partText.get('part/msg_exact_limit/prt_exact_limit', 'part')?.text).toBe(nextText);
});

it('keeps serialized work linear in streamed v1 delta length', async () => {
  const { publish } = await fixture();
  publish({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_linear_work',
        messageID: 'msg_linear_work',
        sessionID: kiloSessionId,
        type: 'text',
        text: 'seed',
      },
    },
  });
  const chunks = 240;
  const chunk = 'a'.repeat(64);
  const totalTextBytes = chunks * chunk.length;
  const originalStringify = JSON.stringify.bind(JSON) as (
    value: unknown,
    replacer?: unknown,
    space?: unknown
  ) => string | undefined;
  let serializedChars = 0;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((
    value: unknown,
    replacer?: unknown,
    space?: unknown
  ) => {
    const result = originalStringify(value, replacer, space);
    if (typeof result === 'string') serializedChars += result.length;
    return result;
  }) as typeof JSON.stringify);
  let accepted = 0;
  try {
    for (let index = 0; index < chunks; index++) {
      const stored = publish({
        type: 'message.part.delta',
        properties: {
          messageID: 'msg_linear_work',
          sessionID: kiloSessionId,
          partID: 'prt_linear_work',
          field: 'text',
          delta: chunk,
        },
      });
      if (stored !== null) accepted += 1;
    }
  } finally {
    spy.mockRestore();
  }

  expect(accepted).toBe(chunks);
  expect(serializedChars).toBeLessThan(totalTextBytes * 8);
});

it('tracks the exact Kilo v2 byte limit incrementally with absent content and split surrogate pairs', async () => {
  const { queries, partText, publish } = await fixture();
  const id = 'msg_v2_exact_content';
  const high = String.fromCharCode(0xd83d);
  const low = String.fromCharCode(0xde00);
  const special = 'é"\n\\';
  const messageProperties = (filler: string, content?: unknown[]) => ({
    sessionID: kiloSessionId,
    source: { ...source, session: { ...source.session, id: kiloSessionId } },
    message: {
      id,
      type: 'assistant',
      time: { created: 2 },
      text: filler,
      ...(content === undefined ? {} : { content }),
    },
  });
  const finalCore = messageProperties('', [{ type: 'text', text: `${high}${low}${special}` }]);
  const filler = 'a'.repeat(MAX_INGEST_EVENT_BYTES - conversationMessageEnvelopeBytes(finalCore));
  expect(
    conversationMessageEnvelopeBytes(
      messageProperties(filler, [{ type: 'text', text: `${high}${low}${special}` }])
    )
  ).toBe(MAX_INGEST_EVENT_BYTES);

  expect(
    publish({
      type: 'conversation.message.updated',
      properties: messageProperties(filler),
    })
  ).not.toBeNull();
  expect(publish(conversationDelta(id, 'evt_v2_exact_content_high', high))).not.toBeNull();
  expect(
    partText.get('message/msg_v2_exact_content', 'message')?.properties.message.content
  ).toEqual([{ type: 'text', text: high }]);

  let acceptedCallbacks = 0;
  expect(
    publish(conversationDelta(id, 'evt_v2_exact_content_low', `${low}${special}`), false, () => {
      acceptedCallbacks += 1;
    })
  ).not.toBeNull();
  expect(acceptedCallbacks).toBe(1);
  const buffered = partText.get('message/msg_v2_exact_content', 'message');
  expect(buffered?.properties.message.content).toEqual([
    { type: 'text', text: `${high}${low}${special}` },
  ]);
  const beforeCursor = queries.getUpdateCursor();
  let rejectedCallbacks = 0;
  expect(
    publish(conversationDelta(id, 'evt_v2_exact_content_extra', 'x'), false, () => {
      rejectedCallbacks += 1;
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(beforeCursor);
  expect(partText.get('message/msg_v2_exact_content', 'message')).toBe(buffered);
  expect(rejectedCallbacks).toBe(0);

  partText.flush();
  const stored = queries.findByEntityId('message/msg_v2_exact_content');
  expect(stored).not.toBeNull();
  expect(new TextEncoder().encode(stored!.payload).byteLength).toBe(MAX_INGEST_EVENT_BYTES);
  expect(JSON.parse(stored!.payload).properties.message.content).toEqual([
    { type: 'text', text: `${high}${low}${special}` },
  ]);
});

it('tracks the exact Kilo v2 byte limit when a part text field is initially absent', async () => {
  const { queries, partText, publish } = await fixture();
  const id = 'msg_v2_exact_text_field';
  const special = 'é"\n\\';
  const messageProperties = (filler: string, content: unknown[]) => ({
    sessionID: kiloSessionId,
    source: { ...source, session: { ...source.session, id: kiloSessionId } },
    message: {
      id,
      type: 'assistant',
      time: { created: 2 },
      text: filler,
      content,
    },
  });
  const finalCore = messageProperties('', [{ type: 'text', text: special }]);
  const filler = 'a'.repeat(MAX_INGEST_EVENT_BYTES - conversationMessageEnvelopeBytes(finalCore));
  expect(
    conversationMessageEnvelopeBytes(messageProperties(filler, [{ type: 'text', text: special }]))
  ).toBe(MAX_INGEST_EVENT_BYTES);

  expect(
    publish({
      type: 'conversation.message.updated',
      properties: messageProperties(filler, [{ type: 'text' }]),
    })
  ).not.toBeNull();
  const beforeCursor = queries.getUpdateCursor();
  let bufferedCallbacks = 0;
  expect(
    publish(conversationDelta(id, 'evt_v2_exact_field', special), false, () => {
      bufferedCallbacks += 1;
    })
  ).not.toBeNull();
  expect(bufferedCallbacks).toBe(1);
  expect(queries.getUpdateCursor()).toBeGreaterThan(beforeCursor);
  const buffered = partText.get('message/msg_v2_exact_text_field', 'message');
  expect(buffered?.properties.message.content).toEqual([{ type: 'text', text: special }]);
  const afterCursor = queries.getUpdateCursor();
  let rejectedCallbacks = 0;
  expect(
    publish(conversationDelta(id, 'evt_v2_exact_field_extra', 'x'), false, () => {
      rejectedCallbacks += 1;
    })
  ).toBeNull();
  expect(queries.getUpdateCursor()).toBe(afterCursor);
  expect(partText.get('message/msg_v2_exact_text_field', 'message')).toBe(buffered);
  expect(rejectedCallbacks).toBe(0);

  partText.flush();
  const stored = queries.findByEntityId('message/msg_v2_exact_text_field');
  expect(stored).not.toBeNull();
  expect(new TextEncoder().encode(stored!.payload).byteLength).toBe(MAX_INGEST_EVENT_BYTES);
  expect(JSON.parse(stored!.payload).properties.message.content).toEqual([
    { type: 'text', text: special },
  ]);
});

it('serializes conversation event envelopes once and shares identical live and persisted payloads', async () => {
  const { publish } = await fixture();
  const shared = assistantUpdate('msg_v2_shared', 'hello');
  const sharedRun = countEnvelopeSerializations(() => publish(shared));
  expect(sharedRun.result).not.toBeNull();
  expect(sharedRun.count).toBe(1);
  expect(sharedRun.result!.payload).toBe(
    JSON.stringify({
      type: shared.type,
      event: shared.type,
      properties: shared.properties,
    })
  );

  const projectedBase = assistantUpdate('msg_v2_projected', 'hello');
  const projected = {
    type: projectedBase.type,
    properties: {
      ...projectedBase.properties,
      message: {
        ...projectedBase.properties.message,
        error: { type: 'api', message: 'request failed' },
      },
    },
  };
  const projectedRun = countEnvelopeSerializations(() => publish(projected));
  expect(projectedRun.result).not.toBeNull();
  expect(projectedRun.count).toBe(2);

  const liveEvent = {
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_v2_live_work',
        type: 'session.status',
        data: { sessionID: kiloSessionId },
      },
    },
  };
  const liveRun = countEnvelopeSerializations(() => publish(liveEvent));
  expect(liveRun.result).not.toBeNull();
  expect(liveRun.result!.id).toBe(0);
  expect(liveRun.count).toBe(1);
  expect(liveRun.result!.payload).toBe(
    JSON.stringify({
      type: liveEvent.type,
      event: liveEvent.type,
      properties: liveEvent.properties,
    })
  );

  const doneId = 'msg_v2_done_work';
  const doneBase = assistantUpdate(doneId, 'base');
  publish({
    ...doneBase,
    properties: {
      ...doneBase.properties,
      message: { ...doneBase.properties.message, time: { created: 2 } },
    },
  });
  const doneEvent = {
    type: 'conversation.event',
    properties: {
      sessionID: kiloSessionId,
      source: { version: 'v2' },
      event: {
        id: 'evt_v2_done_work',
        type: 'session.text.done',
        data: {
          sessionID: kiloSessionId,
          assistantMessageID: doneId,
          ordinal: 0,
          text: 'final',
        },
      },
    },
  };
  const doneRun = countEnvelopeSerializations(() => publish(doneEvent));
  expect(doneRun.result).not.toBeNull();
  expect(doneRun.count).toBe(2);
  expect(JSON.parse(doneRun.result!.payload).event).toBe('conversation.event');

  const deltaId = 'msg_v2_delta_work';
  const deltaBase = assistantUpdate(deltaId, 'base');
  publish({
    ...deltaBase,
    properties: {
      ...deltaBase.properties,
      message: { ...deltaBase.properties.message, time: { created: 2 } },
    },
  });
  expect(publish(conversationDelta(deltaId, 'evt_v2_delta_work_1', 'a'))).not.toBeNull();
  const deltaRun = countEnvelopeSerializations(() =>
    publish(conversationDelta(deltaId, 'evt_v2_delta_work_2', 'b'))
  );
  expect(deltaRun.result).not.toBeNull();
  expect(deltaRun.count).toBe(1);
});

it('keeps serialized work linear in streamed v2 conversation delta length', async () => {
  const { publish } = await fixture();
  const id = 'msg_v2_linear_work';
  const base = assistantUpdate(id, 'seed');
  publish({
    ...base,
    properties: {
      ...base.properties,
      message: { ...base.properties.message, time: { created: 2 } },
    },
  });
  const chunks = 200;
  const chunk = 'a'.repeat(128);
  const totalTextBytes = chunks * chunk.length;
  const originalStringify = JSON.stringify.bind(JSON) as (
    value: unknown,
    replacer?: unknown,
    space?: unknown
  ) => string | undefined;
  let serializedChars = 0;
  const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((
    value: unknown,
    replacer?: unknown,
    space?: unknown
  ) => {
    const result = originalStringify(value, replacer, space);
    if (typeof result === 'string') serializedChars += result.length;
    return result;
  }) as typeof JSON.stringify);
  let accepted = 0;
  try {
    for (let index = 0; index < chunks; index++) {
      const stored = publish(conversationDelta(id, `evt_v2_linear_${index}`, chunk));
      if (stored !== null) accepted += 1;
    }
  } finally {
    spy.mockRestore();
  }

  expect(accepted).toBe(chunks);
  expect(serializedChars).toBeLessThan(totalTextBytes * 8);
});

it('invalidates a warm v1 buffered part on full updates and removals', async () => {
  const { queries, partText, publish } = await fixture();
  const part = (text: string) => ({
    type: 'message.part.updated',
    properties: {
      part: {
        id: 'prt_invalidate_v1',
        messageID: 'msg_invalidate_v1',
        sessionID: kiloSessionId,
        type: 'text',
        text,
      },
    },
  });
  const delta = (text: string) => ({
    type: 'message.part.delta',
    properties: {
      messageID: 'msg_invalidate_v1',
      sessionID: kiloSessionId,
      partID: 'prt_invalidate_v1',
      field: 'text',
      delta: text,
    },
  });
  publish(part('Hello'));
  publish(delta(' stale'));
  publish(part('Replacement'));
  publish(delta(' extended'));
  expect(partText.get('part/msg_invalidate_v1/prt_invalidate_v1', 'part')?.text).toBe(
    'Replacement extended'
  );

  publish(delta('!'));
  expect(
    publish({
      type: 'message.part.removed',
      properties: {
        messageID: 'msg_invalidate_v1',
        sessionID: kiloSessionId,
        partID: 'prt_invalidate_v1',
      },
    })
  ).not.toBeNull();
  expect(partText.get('part/msg_invalidate_v1/prt_invalidate_v1', 'part')).toBeUndefined();
  expect(publish(delta(' after removal'))).toBeNull();
  expect(queries.findByEntityId('part/msg_invalidate_v1/prt_invalidate_v1')?.payload).toContain(
    'message.part.removed'
  );
});
