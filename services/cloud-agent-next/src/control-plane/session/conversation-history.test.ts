import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { expect, it, onTestFinished, vi } from 'vitest';
import { readKilo2MessagesPage } from './conversation-history.js';
import migrations from './drizzle/migrations.js';
import { createSessionEventQueries } from './event-queries.js';
import { events } from './sqlite-schema.js';

const sessionId = 'workspace_history_test';
const kiloSessionId = 'ses_202401010000aaaaaaaaaaaaaa';
const rootKiloSessionId = 'ses_202401010001bbbbbbbbbbbbbb';
const source = {
  version: 'v2' as const,
  session: {
    id: kiloSessionId,
    location: { directory: '/workspace/app' },
    time: { created: 1, updated: 2 },
  },
};

type RecordedQuery = { query: string; params: SQLInputValue[] };

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const recorded: RecordedQuery[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        recorded.push({ query, params });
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
  // The fixture starts from an already-backfilled session so payload query counts
  // measure only history page reads.
  sqlite.exec('INSERT INTO cost_backfill_state (id, cursor, complete) VALUES (1, 0, 1)');
  const queries = createSessionEventQueries(db, storage);
  const insertMessage = (input: {
    id: string;
    created: number;
    type?: string;
    content?: unknown[];
    mutationCursor: number;
  }) => {
    const { id, created, type = 'assistant', content, mutationCursor } = input;
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          type: 'conversation.message.updated',
          event: 'conversation.message.updated',
          properties: {
            sessionID: kiloSessionId,
            source,
            message: {
              id,
              type,
              time: { created, completed: created + 1 },
              ...(content === undefined ? {} : { content }),
            },
          },
        }),
        timestamp: created,
        entity_id: `message/${id}`,
        mutation_cursor: mutationCursor,
      })
      .run();
  };
  const readPage = (input: {
    limit?: number;
    cursor?: string;
    toolDisplay?: 'full' | 'preview';
  }) => {
    recorded.length = 0;
    return readKilo2MessagesPage(
      {
        db,
        storage,
        queries,
        sessionId,
        rootKiloSessionId,
        kiloSessionId,
        metadata: null,
        ...input,
      },
      source
    );
  };
  return { db, queries, insertMessage, readPage, recorded, sqlite };
}

function payloadQueries(recorded: RecordedQuery[]) {
  return recorded.filter(
    ({ query }) =>
      /select/i.test(query) &&
      /payload/i.test(query) &&
      !/length\(/i.test(query) &&
      !/json_valid\(/i.test(query) &&
      /from\s+[`"]?events/i.test(query)
  );
}

it('reads payloads in bounded primary-key batches and pages in order', async () => {
  const { insertMessage, readPage, recorded } = await fixture();
  for (let index = 1; index <= 70; index++) {
    insertMessage({
      id: `msg_${String(index).padStart(3, '0')}`,
      created: index,
      type: 'user',
      mutationCursor: index,
    });
  }

  const page = readPage({ limit: 70, toolDisplay: 'full' });
  expect(page.messages).toHaveLength(70);
  expect(page.messages.map(item => item.message.id)).toEqual(
    Array.from({ length: 70 }, (_, index) => `msg_${String(index + 1).padStart(3, '0')}`)
  );
  expect(page.nextCursor).toBeNull();
  expect(page.omittedItemCount).toBe(0);
  expect(page.totalCostMicrodollars).toBe(0);
  expect(page.updateCursor).toBe(0);

  const reads = payloadQueries(recorded);
  expect(reads).toHaveLength(2);
  expect(reads.every(({ query }) => /\bin\b/i.test(query))).toBe(true);
  expect(reads.map(({ params }) => params.length)).toEqual([64, 6]);

  const first = readPage({ limit: 60, toolDisplay: 'full' });
  expect(first.messages).toHaveLength(60);
  expect(first.messages[0]?.message.id).toBe('msg_011');
  expect(first.messages[59]?.message.id).toBe('msg_070');
  expect(first.nextCursor).not.toBeNull();
  const second = readPage({ limit: 60, cursor: first.nextCursor!, toolDisplay: 'full' });
  expect(second.messages.map(item => item.message.id)).toEqual(
    Array.from({ length: 10 }, (_, index) => `msg_${String(index + 1).padStart(3, '0')}`)
  );
  expect(second.nextCursor).toBeNull();
});

it('seeks the partial covering index for first and cursor-paginated pages', async () => {
  const { insertMessage, readPage, recorded, sqlite } = await fixture();
  for (let index = 1; index <= 3; index++) {
    insertMessage({
      id: `msg_${String(index).padStart(3, '0')}`,
      created: index,
      type: 'user',
      mutationCursor: index,
    });
  }
  const plan = () => {
    const candidate = recorded.find(
      ({ query }) => /\bselect\b/i.test(query) && /\border by\b/i.test(query)
    );
    if (candidate === undefined) throw new Error('Missing candidate query');
    return sqlite
      .prepare(`EXPLAIN QUERY PLAN ${candidate.query}`)
      .all(...candidate.params)
      .map(row => String((row as { detail: unknown }).detail))
      .join('\n');
  };

  const first = readPage({ limit: 2, toolDisplay: 'full' });
  expect(first.nextCursor).not.toBeNull();
  const firstPlan = plan();
  expect(firstPlan).toMatch(/USING (?:COVERING )?INDEX idx_events_kilo2_messages/);
  expect(firstPlan).not.toMatch(/SCAN events\b/i);
  expect(firstPlan).not.toContain('events_entity_id_unique');
  expect(firstPlan).not.toContain('idx_events_type');
  expect(firstPlan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);

  readPage({ limit: 2, cursor: first.nextCursor!, toolDisplay: 'full' });
  const cursorPlan = plan();
  expect(cursorPlan).toMatch(/USING (?:COVERING )?INDEX idx_events_kilo2_messages/);
  expect(cursorPlan).not.toMatch(/SCAN events\b/i);
  expect(cursorPlan).not.toContain('events_entity_id_unique');
  expect(cursorPlan).not.toContain('idx_events_type');
  expect(cursorPlan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);
});

it('fails the page read when a stored message payload is malformed', async () => {
  const { insertMessage, readPage, sqlite } = await fixture();
  insertMessage({ id: 'msg_corrupt', created: 1, type: 'user', mutationCursor: 1 });
  sqlite
    .prepare('UPDATE events SET payload = ? WHERE entity_id = ?')
    .run('{', 'message/msg_corrupt');
  expect(() => readPage({ limit: 1, toolDisplay: 'full' })).toThrow('malformed JSON');
});

it(
  'pins the malformed-message index instead of letting the message index serve the probe',
  async () => {
    const { insertMessage, readPage, recorded, sqlite } = await fixture();
    insertMessage({ id: 'msg_001', created: 1, type: 'user', mutationCursor: 1 });
    readPage({ limit: 1, toolDisplay: 'full' });
    const malformed = recorded.find(
      ({ query }) => /json_valid\(/i.test(query) && /=\s*0\b/.test(query)
    );
    if (malformed === undefined) throw new Error('Missing malformed payload probe');
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${malformed.query}`)
      .all(...malformed.params)
      .map(row => String((row as { detail: unknown }).detail))
      .join('\n');
    expect(plan).toMatch(/USING (?:COVERING )?INDEX idx_events_malformed_messages/);
    expect(plan).not.toMatch(/SCAN events\b/i);
    expect(plan).not.toContain('events_entity_id_unique');
    expect(plan).not.toContain('idx_events_type');
    expect(plan).not.toContain('idx_events_kilo2_messages');
    expect(plan).not.toContain('idx_events_messages_session_id');
    expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);
  }
);

it('previews an oversized stored row once and stops without reading older rows', async () => {
  const { insertMessage, readPage, recorded } = await fixture();
  const bigText = 'x'.repeat(1_200_000);
  insertMessage({
    id: 'msg_big',
    created: 2,
    type: 'user',
    content: [{ type: 'text', text: bigText }],
    mutationCursor: 2,
  });
  insertMessage({
    id: 'msg_older',
    created: 1,
    type: 'user',
    mutationCursor: 1,
  });

  const page = readPage({ limit: 10, toolDisplay: 'preview' });
  expect(page.messages.map(item => item.message.id)).toEqual(['msg_big']);
  expect(page.nextCursor).not.toBeNull();
  const reads = payloadQueries(recorded);
  expect(reads).toHaveLength(1);
  expect(reads[0]?.params).toEqual([expect.any(Number)]);
});

it('projects and serializes an oversized preview tool row exactly once', async () => {
  const { insertMessage, readPage } = await fixture();
  const messageId = 'msg_tool';
  insertMessage({
    id: messageId,
    created: 1,
    type: 'assistant',
    mutationCursor: 7,
    content: [
      {
        type: 'tool',
        name: 'bash',
        state: {
          status: 'completed',
          input: { command: 'cat big' },
          content: [{ type: 'text', text: 'y'.repeat(1_200_000) }],
        },
      },
    ],
  });

  const original = TextEncoder.prototype.encode;
  const encodedMessageItems: string[] = [];
  const encodeSpy = vi.spyOn(TextEncoder.prototype, 'encode').mockImplementation(function (
    this: TextEncoder,
    input = ''
  ) {
    if (input.includes(messageId)) encodedMessageItems.push(input);
    return original.call(this, input);
  });
  onTestFinished(() => encodeSpy.mockRestore());

  const page = readPage({ limit: 10, toolDisplay: 'preview' });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]?.message.id).toBe(messageId);
  const firstContent = page.messages[0]?.message.content?.[0] as unknown as {
    cloudDetail?: unknown;
  };
  expect(firstContent.cloudDetail).toEqual(expect.objectContaining({ revision: 7 }));
  expect(encodedMessageItems).toHaveLength(1);
});
