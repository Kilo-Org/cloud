import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { expect, it, onTestFinished } from 'vitest';
import migrations from './drizzle/migrations.js';
import { createSessionEventQueries } from './event-queries.js';
import {
  MAX_SESSION_PAGE_BYTES,
  readSessionMessagesPage,
  type SessionMessagesPage,
} from './history.js';
import { events } from './sqlite-schema.js';

type V1MessagesPage = Extract<SessionMessagesPage, { source: { version: 'v1' } }>;

const sessionId = 'workspace_history_test';
const kiloSessionId = 'ses_202401010000aaaaaaaaaaaaaa';
const rootKiloSessionId = 'ses_202401010001bbbbbbbbbbbbbb';

type RecordedQuery = { query: string; params: SQLInputValue[]; yielded: number };

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const recorded: RecordedQuery[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        const entry: RecordedQuery = { query, params, yielded: 0 };
        recorded.push(entry);
        const statement = sqlite.prepare(query);
        const columns = statement.columns();
        let rows: ReturnType<typeof statement.all> | undefined;
        const allRows = () => {
          if (rows === undefined) {
            rows = statement.all(...params);
            entry.yielded += rows.length;
          }
          return rows;
        };
        if (columns.length === 0) allRows();
        return {
          toArray: () => allRows(),
          raw: () => ({
            toArray: () => allRows().map(row => columns.map(column => row[column.name])),
          }),
          *[Symbol.iterator]() {
            if (rows !== undefined) {
              yield* rows;
              return;
            }
            for (const row of statement.iterate(...params)) {
              entry.yielded += 1;
              yield row;
            }
          },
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
  sqlite.exec('INSERT INTO cost_backfill_state (id, cursor, complete) VALUES (1, 0, 1)');
  const queries = createSessionEventQueries(db, storage);
  const insertMessage = (input: {
    id: string;
    created: number;
    role?: 'user' | 'assistant';
    mutationCursor: number;
  }) => {
    const { id, created, role = 'assistant', mutationCursor } = input;
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          type: 'message.updated',
          event: 'message.updated',
          properties: {
            info: {
              id,
              sessionID: kiloSessionId,
              role,
              time: { created, completed: created + 1 },
            },
          },
        }),
        timestamp: created,
        entity_id: `message/${id}`,
        mutation_cursor: mutationCursor,
      })
      .run();
  };
  const insertPart = (input: {
    messageId: string;
    partId: string;
    created: number;
    mutationCursor: number;
    part?: Record<string, unknown>;
  }) => {
    const { messageId, partId, created, mutationCursor, part } = input;
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          type: 'message.part.updated',
          event: 'message.part.updated',
          properties: {
            part: part ?? {
              id: partId,
              sessionID: kiloSessionId,
              messageID: messageId,
              type: 'text',
              text: partId,
            },
          },
        }),
        timestamp: created,
        entity_id: `part/${messageId}/${partId}`,
        mutation_cursor: mutationCursor,
      })
      .run();
  };
  const insertRemoval = (input: {
    event: 'message.removed' | 'message.part.removed';
    messageId: string;
    partId?: string;
    mutationCursor: number;
    sessionId?: string;
    payloadSessionId?: string;
    entityId?: string | null;
  }) => {
    const {
      event,
      messageId,
      partId,
      mutationCursor,
      sessionId: removalSessionId = sessionId,
      payloadSessionId = kiloSessionId,
      entityId = null,
    } = input;
    db.insert(events)
      .values({
        execution_id: '',
        session_id: removalSessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          event,
          properties: {
            sessionID: payloadSessionId,
            messageID: messageId,
            ...(partId === undefined ? {} : { partID: partId }),
          },
        }),
        timestamp: mutationCursor,
        entity_id: entityId,
        mutation_cursor: mutationCursor,
      })
      .run();
  };
  const insertMalformed = (payload: string) => {
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload,
        timestamp: 0,
        entity_id: null,
        mutation_cursor: 0,
      })
      .run();
  };
  const insertSessionInfo = (info: Record<string, unknown> | null) => {
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          type: 'session.updated',
          event: 'session.updated',
          properties: { info },
        }),
        timestamp: 0,
        entity_id: `session/${kiloSessionId}`,
        mutation_cursor: 0,
      })
      .run();
  };
  const readPage = (input: {
    limit?: number;
    cursor?: string;
    toolDisplay?: 'full' | 'preview';
    parentID?: string;
  }) => {
    recorded.length = 0;
    const page = readSessionMessagesPage({
      db,
      storage,
      queries,
      sessionId,
      rootKiloSessionId,
      kiloSessionId,
      metadata: null,
      ...input,
    });
    if (page.source.version !== 'v1') throw new Error('expected v1 history page');
    return page as V1MessagesPage;
  };
  return {
    sqlite,
    queries,
    insertMessage,
    insertPart,
    insertRemoval,
    insertMalformed,
    insertSessionInfo,
    readPage,
    recorded,
  };
}

function assertIndexedPlans(recorded: RecordedQuery[], sqlite: DatabaseSync) {
  const selects = recorded.filter(({ query }) => /^\s*select\b/i.test(query));
  expect(selects.length).toBeGreaterThan(0);
  for (const { query, params } of selects) {
    const details = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${query}`)
      .all(...params)
      .map(row => String((row as { detail: unknown }).detail));
    expect(details.join('\n')).not.toMatch(/CORRELATED SCALAR SUBQUERY/i);
    expect(details.join('\n')).not.toMatch(/\bSCAN\s+(?:events|e)\b/i);
    expect(details.join('\n')).not.toMatch(/idx_events_type/i);
  }
  const metadata = recorded.find(
    ({ query }) => /^\s*select\b/i.test(query) && query.includes('json_each(')
  );
  expect(metadata).toBeDefined();
  const metadataPlan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${metadata!.query}`)
    .all(...metadata!.params)
    .map(row => String((row as { detail: unknown }).detail))
    .join('\n');
  expect(metadataPlan).toContain('SEARCH e USING INDEX events_entity_id_unique');
  expect(metadataPlan).not.toMatch(/TEMP B-TREE/i);
  const removal = recorded.find(
    ({ query }) => query.includes("'message.part.removed'") && query.includes('json_valid')
  );
  expect(removal).toBeDefined();
  const removalPlan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${removal!.query}`)
    .all(...removal!.params)
    .map(row => String((row as { detail: unknown }).detail))
    .join('\n');
  expect(removalPlan).toContain('idx_events_kilocode_removals');
}

it('filters legacy message removals by mutation cursor and pages past them', async () => {
  const { insertMessage, insertRemoval, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_a', created: 1, mutationCursor: 10 });
  insertMessage({ id: 'msg_b', created: 2, mutationCursor: 20 });
  insertMessage({ id: 'msg_c', created: 3, mutationCursor: 5 });
  insertMessage({ id: 'msg_d', created: 4, mutationCursor: 1 });
  insertMessage({ id: 'msg_e', created: 5, mutationCursor: 2 });
  insertRemoval({ event: 'message.removed', messageId: 'msg_a', mutationCursor: 11 });
  insertRemoval({ event: 'message.removed', messageId: 'msg_b', mutationCursor: 20 });
  insertRemoval({ event: 'message.removed', messageId: 'msg_c', mutationCursor: 6 });

  const first = readPage({ limit: 1 });
  expect(first.messages.map(item => item.info.id)).toEqual(['msg_e']);
  expect(first.nextCursor).not.toBeNull();
  assertIndexedPlans(recorded, sqlite);

  const second = readPage({ limit: 1, cursor: first.nextCursor! });
  expect(second.messages.map(item => item.info.id)).toEqual(['msg_d']);
  expect(second.nextCursor).not.toBeNull();

  const third = readPage({ limit: 1, cursor: second.nextCursor! });
  expect(third.messages.map(item => item.info.id)).toEqual(['msg_b']);
  expect(third.nextCursor).toBeNull();

  const all = readPage({ limit: 10 });
  expect(all.messages.map(item => item.info.id)).toEqual(['msg_b', 'msg_d', 'msg_e']);
  expect(all.nextCursor).toBeNull();
});

it('excludes legacy-removed parts across batched reads', async () => {
  const { insertMessage, insertPart, insertRemoval, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_parts', created: 1, mutationCursor: 10 });
  for (let index = 0; index < 65; index++) {
    const partId = `prt_${String(index).padStart(3, '0')}`;
    insertPart({ messageId: 'msg_parts', partId, created: 2, mutationCursor: 5 });
  }
  insertRemoval({
    event: 'message.part.removed',
    messageId: 'msg_parts',
    partId: 'prt_001',
    mutationCursor: 6,
  });
  insertRemoval({
    event: 'message.part.removed',
    messageId: 'msg_parts',
    partId: 'prt_063',
    mutationCursor: 6,
  });
  // An older removal leaves a newer part visible.
  insertRemoval({
    event: 'message.part.removed',
    messageId: 'msg_parts',
    partId: 'prt_002',
    mutationCursor: 5,
  });

  const page = readPage({ limit: 10 });
  expect(page.messages).toHaveLength(1);
  const ids = page.messages[0]!.parts.map(part => part.id);
  expect(ids).toHaveLength(63);
  expect(ids).toEqual(
    Array.from({ length: 65 }, (_, index) => `prt_${String(index).padStart(3, '0')}`).filter(
      id => id !== 'prt_001' && id !== 'prt_063'
    )
  );
  expect(ids).not.toContain('prt_001');
  expect(ids).not.toContain('prt_063');
  assertIndexedPlans(recorded, sqlite);
});

it('advances past a batch whose parts are all removed', async () => {
  const { insertMessage, insertPart, insertRemoval, readPage } = await fixture();
  insertMessage({ id: 'msg_removed_parts', created: 1, mutationCursor: 10 });
  for (let index = 0; index < 65; index++) {
    const partId = `prt_${String(index).padStart(3, '0')}`;
    insertPart({ messageId: 'msg_removed_parts', partId, created: 2, mutationCursor: 5 });
    if (index < 64) {
      insertRemoval({
        event: 'message.part.removed',
        messageId: 'msg_removed_parts',
        partId,
        mutationCursor: 6,
      });
    }
  }
  const page = readPage({ limit: 10 });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]!.parts.map(part => part.id)).toEqual(['prt_064']);
});

it('seeks the partial covering index for first and cursor-paginated v1 pages', async () => {
  const { insertMessage, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_001', created: 1, mutationCursor: 1 });
  insertMessage({ id: 'msg_002', created: 2, mutationCursor: 2 });
  insertMessage({ id: 'msg_003', created: 3, mutationCursor: 3 });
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

  const first = readPage({ limit: 2 });
  expect(first.nextCursor).not.toBeNull();
  const firstPlan = plan();
  expect(firstPlan).toMatch(/USING (?:COVERING )?INDEX idx_events_v1_messages/);
  expect(firstPlan).not.toMatch(/SCAN events\b/i);
  expect(firstPlan).not.toContain('idx_events_messages_session_id');
  expect(firstPlan).not.toContain('events_entity_id_unique');
  expect(firstPlan).not.toContain('idx_events_type');
  expect(firstPlan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);

  readPage({ limit: 2, cursor: first.nextCursor! });
  const cursorPlan = plan();
  expect(cursorPlan).toMatch(/USING (?:COVERING )?INDEX idx_events_v1_messages/);
  expect(cursorPlan).not.toMatch(/SCAN events\b/i);
  expect(cursorPlan).not.toContain('idx_events_messages_session_id');
  expect(cursorPlan).not.toContain('events_entity_id_unique');
  expect(cursorPlan).not.toContain('idx_events_type');
  expect(cursorPlan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);
});

it('pages through equal timestamps and message ids using the keyset row value', async () => {
  const { insertMessage, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_a', created: 5, mutationCursor: 1 });
  insertMessage({ id: 'msg_b', created: 5, mutationCursor: 2 });
  insertMessage({ id: 'msg_c', created: 5, mutationCursor: 3 });
  insertMessage({ id: 'msg_d', created: 4, mutationCursor: 4 });
  const first = readPage({ limit: 2 });
  // Page rows are returned oldest-first after finalizeHistoryPage reverses the keyset batch.
  expect(first.messages.map(item => item.info.id)).toEqual(['msg_b', 'msg_c']);
  expect(first.nextCursor).not.toBeNull();
  const second = readPage({ limit: 2, cursor: first.nextCursor! });
  expect(second.messages.map(item => item.info.id)).toEqual(['msg_d', 'msg_a']);
  expect(second.nextCursor).toBeNull();
  const candidate = recorded.find(
    ({ query }) => /\bselect\b/i.test(query) && /\border by\b/i.test(query)
  );
  expect(candidate?.query).toMatch(/<\s*\(\?,\s*\?,\s*\?\)/);
  const plan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${candidate!.query}`)
    .all(...candidate!.params)
    .map(row => String((row as { detail: unknown }).detail))
    .join('\n');
  expect(plan).toMatch(/USING (?:COVERING )?INDEX idx_events_v1_messages/);
  expect(plan).not.toMatch(/USE TEMP B-TREE FOR ORDER BY/i);
});

it('fails the page read when a stored v1 message payload is malformed', async () => {
  const { insertMessage, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_corrupt', created: 1, mutationCursor: 1 });
  sqlite
    .prepare('UPDATE events SET payload = ? WHERE entity_id = ?')
    .run('{', 'message/msg_corrupt');
  expect(() => readPage({ limit: 1 })).toThrow('malformed JSON');
  const malformed = recorded.find(
    ({ query }) => /json_valid\(/i.test(query) && /=\s*0\b/.test(query)
  );
  expect(malformed).toBeDefined();
  const plan = sqlite
    .prepare(`EXPLAIN QUERY PLAN ${malformed!.query}`)
    .all(...malformed!.params)
    .map(row => String((row as { detail: unknown }).detail))
    .join('\n');
  expect(plan).toMatch(/USING (?:COVERING )?INDEX idx_events_malformed_messages/);
  expect(plan).not.toContain('idx_events_v1_messages');
  expect(plan).not.toContain('idx_events_messages_session_id');
});

it('ignores malformed payloads, entity tombstones, and other-session removals', async () => {
  const { insertMessage, insertRemoval, insertMalformed, readPage } = await fixture();
  insertMalformed('{');
  insertMessage({ id: 'msg_keep', created: 2, mutationCursor: 5 });
  insertMessage({ id: 'msg_gone', created: 3, mutationCursor: 4 });
  insertRemoval({
    event: 'message.removed',
    messageId: 'msg_keep',
    mutationCursor: 10,
    entityId: 'removal/msg_keep',
  });
  insertRemoval({
    event: 'message.removed',
    messageId: 'msg_keep',
    mutationCursor: 10,
    sessionId: 'workspace_other',
  });
  insertRemoval({
    event: 'message.removed',
    messageId: 'msg_keep',
    mutationCursor: 10,
    payloadSessionId: 'ses_other',
  });
  insertRemoval({ event: 'message.removed', messageId: 'msg_gone', mutationCursor: 5 });

  const page = readPage({ limit: 10 });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_keep']);
});

it('batches part metadata, info, and payload reads across messages', async () => {
  const { insertMessage, insertPart, readPage, recorded, sqlite } = await fixture();
  for (let message = 0; message < 5; message++) {
    insertMessage({
      id: `msg_batch_${message}`,
      created: message + 1,
      mutationCursor: message + 1,
    });
    for (let part = 0; part < 16; part++) {
      insertPart({
        messageId: `msg_batch_${message}`,
        partId: `prt_${part}`,
        created: message + 2,
        mutationCursor: message + 2,
      });
    }
  }

  const page = readPage({ limit: 50 });
  expect(page.messages.map(item => item.info.id)).toEqual(
    Array.from({ length: 5 }, (_, index) => `msg_batch_${index}`)
  );
  expect(page.messages.map(item => item.parts.length)).toEqual([16, 16, 16, 16, 16]);
  expect(page.omittedItemCount).toBe(0);
  assertIndexedPlans(recorded, sqlite);

  const selects = recorded.filter(({ query }) => /^\s*select\b/i.test(query));
  const metadataQueries = selects.filter(({ query }) => query.includes('json_each('));
  const infoQueries = selects.filter(
    ({ query, params }) =>
      query.includes(`json_extract("payload", '$.properties.info')`) &&
      params.includes(`session/${kiloSessionId}`)
  );
  const partPayloadQueries = selects.filter(
    ({ query }) =>
      query.includes(`json_extract("payload", '$.properties.part')`) && !query.includes('length(')
  );
  expect(metadataQueries).toHaveLength(1);
  expect(metadataQueries[0]!.query).toContain('jsonb(');
  expect(metadataQueries[0]!.query).toContain('LIMIT -1');
  expect(infoQueries).toHaveLength(1);
  expect(partPayloadQueries).toHaveLength(2);
  for (const { params } of partPayloadQueries) expect(params.length).toBeLessThanOrEqual(64);
});

it('reads session info in one conditional query and preserves parentID', async () => {
  const { insertSessionInfo, readPage, recorded } = await fixture();
  insertSessionInfo({ id: kiloSessionId, title: 'session', parentID: 'ses_stored_parent' });

  const page = readPage({ parentID: 'ses_requested_parent' });
  expect(page.info).toEqual({
    id: kiloSessionId,
    title: 'session',
    parentID: 'ses_requested_parent',
  });
  expect(page.omittedItemCount).toBe(0);

  const sessionInfoQueries = recorded.filter(
    ({ query, params }) =>
      /^\s*select\b/i.test(query) &&
      params.includes(sessionId) &&
      params.includes(`session/${kiloSessionId}`)
  );
  expect(sessionInfoQueries).toHaveLength(1);
  expect(sessionInfoQueries[0]!.query).toContain('case when');
});

it('omits oversized, malformed, and mismatched session info and ignores a missing row', async () => {
  const oversized = await fixture();
  oversized.insertSessionInfo({
    id: kiloSessionId,
    title: 'x'.repeat(MAX_SESSION_PAGE_BYTES),
    marker: 'secret',
  });
  const oversizedPage = oversized.readPage({ parentID: 'ses_parent' });
  expect(oversizedPage.info).toEqual({ id: kiloSessionId, parentID: 'ses_parent' });
  expect(oversizedPage.omittedItemCount).toBe(1);
  const oversizedQueries = oversized.recorded.filter(
    ({ query, params }) =>
      /^\s*select\b/i.test(query) &&
      params.includes(sessionId) &&
      params.includes(`session/${kiloSessionId}`)
  );
  expect(oversizedQueries).toHaveLength(1);

  const malformed = await fixture();
  malformed.insertSessionInfo({ id: 42 });
  const malformedPage = malformed.readPage({ parentID: 'ses_parent' });
  expect(malformedPage.info).toEqual({ id: kiloSessionId, parentID: 'ses_parent' });
  expect(malformedPage.omittedItemCount).toBe(1);

  const mismatched = await fixture();
  mismatched.insertSessionInfo({ id: 'ses_other' });
  const mismatchedPage = mismatched.readPage({ parentID: 'ses_parent' });
  expect(mismatchedPage.info).toEqual({ id: kiloSessionId, parentID: 'ses_parent' });
  expect(mismatchedPage.omittedItemCount).toBe(1);

  const missing = await fixture();
  const missingPage = missing.readPage({ parentID: 'ses_parent' });
  expect(missingPage.info).toEqual({ id: kiloSessionId, parentID: 'ses_parent' });
  expect(missingPage.omittedItemCount).toBe(0);
});

it('reads 130 part payloads in three bounded primary-key batches', async () => {
  const { insertMessage, insertPart, readPage, recorded } = await fixture();
  insertMessage({ id: 'msg_many', created: 1, mutationCursor: 1 });
  for (let index = 0; index < 130; index++) {
    insertPart({
      messageId: 'msg_many',
      partId: `prt_${String(index).padStart(3, '0')}`,
      created: 2,
      mutationCursor: 2,
    });
  }

  const page = readPage({ limit: 10 });
  expect(page.messages[0]!.parts.map(item => item.id)).toEqual(
    Array.from({ length: 130 }, (_, index) => `prt_${String(index).padStart(3, '0')}`)
  );
  const partPayloadQueries = recorded.filter(
    ({ query }) =>
      /^\s*select\b/i.test(query) &&
      query.includes(`json_extract("payload", '$.properties.part')`) &&
      !query.includes('length(')
  );
  expect(partPayloadQueries).toHaveLength(3);
  for (const { params } of partPayloadQueries) expect(params.length).toBeLessThanOrEqual(64);
});

it('re-prefetches later parts when skipped parts free room', async () => {
  const { insertMessage, insertPart, readPage } = await fixture();
  insertMessage({ id: 'msg_skip', created: 1, mutationCursor: 1 });
  const large = 'x'.repeat(1_500_000);
  for (const partId of ['prt_a', 'prt_b']) {
    insertPart({
      messageId: 'msg_skip',
      partId,
      created: 2,
      mutationCursor: 2,
      part: { id: partId, sessionID: kiloSessionId, messageID: 'msg_skip', text: large },
    });
  }
  insertPart({
    messageId: 'msg_skip',
    partId: 'prt_c',
    created: 2,
    mutationCursor: 2,
    part: {
      id: 'prt_c',
      sessionID: kiloSessionId,
      messageID: 'msg_skip',
      type: 'text',
      text: large,
    },
  });

  const page = readPage({ limit: 10 });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]!.parts.map(item => item.id)).toEqual(['prt_c']);
  expect(page.omittedItemCount).toBe(2);
});

it('isolates parts across prefix-overlapping message ids', async () => {
  const { insertMessage, insertPart, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_overlap', created: 1, mutationCursor: 1 });
  insertMessage({ id: 'msg_overlap/nested', created: 2, mutationCursor: 2 });
  insertPart({ messageId: 'msg_overlap', partId: 'prt_own', created: 3, mutationCursor: 3 });
  insertPart({
    messageId: 'msg_overlap/nested',
    partId: 'prt_nested',
    created: 4,
    mutationCursor: 4,
  });

  const page = readPage({ limit: 10 });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_overlap', 'msg_overlap/nested']);
  expect(page.messages[0]!.parts.map(item => item.id)).toEqual(['prt_own']);
  expect(page.messages[1]!.parts.map(item => item.id)).toEqual(['prt_nested']);
  assertIndexedPlans(recorded, sqlite);
});

it('fills a preview cache tail across turn-boundary pages using remaining limits', async () => {
  const { insertMessage, readPage } = await fixture();
  for (let index = 1; index <= 60; index++) {
    insertMessage({
      id: `msg_${index}`,
      created: index,
      role: index === 1 || index === 51 ? 'user' : 'assistant',
      mutationCursor: index,
    });
  }
  const first = readPage({ limit: 50, toolDisplay: 'preview' });
  expect(first.messages.map(item => item.info.id)).toEqual(
    Array.from({ length: 10 }, (_, offset) => `msg_${51 + offset}`)
  );
  expect(first.nextCursor).not.toBeNull();
  const older = readPage({
    limit: 50 - first.messages.length,
    cursor: first.nextCursor!,
    toolDisplay: 'preview',
  });
  expect([...older.messages, ...first.messages].map(item => item.info.id)).toEqual(
    Array.from({ length: 50 }, (_, offset) => `msg_${11 + offset}`)
  );
});

it('fits a large completed tool preview from its JSON text size estimate', async () => {
  const { insertMessage, insertPart, readPage } = await fixture();
  insertMessage({ id: 'msg_tool', created: 1, mutationCursor: 1 });
  insertPart({
    messageId: 'msg_tool',
    partId: 'prt_tool',
    created: 2,
    mutationCursor: 7,
    part: {
      id: 'prt_tool',
      sessionID: kiloSessionId,
      messageID: 'msg_tool',
      type: 'tool',
      callID: 'call_tool',
      tool: 'write',
      state: {
        status: 'completed',
        input: { filePath: '/repo/a.ts' },
        output: 'x'.repeat(10_000),
        metadata: {},
      },
    },
  });

  const page = readPage({ limit: 10, toolDisplay: 'preview' });
  expect(page.messages).toHaveLength(1);
  const part = page.messages[0]!.parts[0] as unknown as {
    state: { output: string };
    cloudDetail?: { revision: number };
  };
  expect(part.state.output).toHaveLength(1024);
  expect(part.cloudDetail?.revision).toBe(7);
  expect(page.omittedItemCount).toBe(0);
});

it('measures stored part bytes in JSON text for the preview soft budget', async () => {
  const { insertMessage, insertPart, readPage, recorded, sqlite } = await fixture();
  insertMessage({ id: 'msg_newest', created: 10, mutationCursor: 10 });
  insertPart({
    messageId: 'msg_newest',
    partId: 'prt_newest',
    created: 11,
    mutationCursor: 11,
    part: {
      id: 'prt_newest',
      sessionID: kiloSessionId,
      messageID: 'msg_newest',
      type: 'text',
      text: 'ok',
    },
  });
  insertMessage({ id: 'msg_escaped', created: 1, mutationCursor: 1 });
  insertPart({
    messageId: 'msg_escaped',
    partId: 'prt_escaped',
    created: 2,
    mutationCursor: 2,
    part: {
      id: 'prt_escaped',
      sessionID: kiloSessionId,
      messageID: 'msg_escaped',
      type: 'text',
      text: '\0'.repeat(180_000),
    },
  });

  const page = readPage({ limit: 10, toolDisplay: 'preview' });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_newest']);
  expect(page.nextCursor).not.toBeNull();
  assertIndexedPlans(recorded, sqlite);
});

it('keeps preview tool estimates non-negative for escaped outputs', async () => {
  const { insertMessage, insertPart, readPage } = await fixture();
  insertMessage({ id: 'msg_newest', created: 10, mutationCursor: 10 });
  insertPart({
    messageId: 'msg_newest',
    partId: 'prt_newest',
    created: 11,
    mutationCursor: 11,
  });
  insertMessage({ id: 'msg_tools', created: 1, mutationCursor: 1 });
  for (let index = 0; index < 50; index++) {
    const partId = `prt_tool_${String(index).padStart(2, '0')}`;
    insertPart({
      messageId: 'msg_tools',
      partId,
      created: 2,
      mutationCursor: 2,
      part: {
        id: partId,
        sessionID: kiloSessionId,
        messageID: 'msg_tools',
        type: 'tool',
        callID: `call_${index}`,
        tool: 'write',
        state: {
          status: 'completed',
          input: { filePath: '/repo/a.ts' },
          output: '\0'.repeat(5000),
          metadata: {},
        },
      },
    });
  }

  const page = readPage({ limit: 10, toolDisplay: 'preview' });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_newest']);
  expect(page.nextCursor).not.toBeNull();
});

it('bounds streamed part metadata to the remaining preview budget', async () => {
  const { insertMessage, insertPart, readPage, recorded } = await fixture();
  insertMessage({ id: 'msg_first', created: 100, mutationCursor: 100 });
  insertPart({
    messageId: 'msg_first',
    partId: 'prt_first',
    created: 101,
    mutationCursor: 101,
  });
  insertMessage({ id: 'msg_big', created: 90, mutationCursor: 90 });
  insertPart({
    messageId: 'msg_big',
    partId: 'prt_big',
    created: 91,
    mutationCursor: 91,
    part: {
      id: 'prt_big',
      sessionID: kiloSessionId,
      messageID: 'msg_big',
      type: 'text',
      text: '\0'.repeat(180_000),
    },
  });
  for (let message = 0; message < 10; message++) {
    const messageId = `msg_later_${message}`;
    insertMessage({ id: messageId, created: 80 - message, mutationCursor: 80 - message });
    for (let part = 0; part < 5; part++) {
      insertPart({
        messageId,
        partId: `prt_${part}`,
        created: 81,
        mutationCursor: 81,
      });
    }
  }

  const page = readPage({ limit: 50, toolDisplay: 'preview' });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_first']);
  expect(page.nextCursor).not.toBeNull();
  const metadata = recorded.find(
    ({ query }) => /^\s*select\b/i.test(query) && query.includes('json_each(')
  );
  expect(metadata).toBeDefined();
  expect(metadata!.yielded).toBeGreaterThan(0);
  expect(metadata!.yielded).toBeLessThanOrEqual(4);
});

it('stops scanning rejected candidate parts past the preview budget', async () => {
  const { insertMessage, insertPart, readPage, recorded } = await fixture();
  insertMessage({ id: 'msg_first', created: 100, mutationCursor: 100 });
  insertPart({
    messageId: 'msg_first',
    partId: 'prt_first',
    created: 101,
    mutationCursor: 101,
  });
  insertMessage({ id: 'msg_big', created: 90, mutationCursor: 90 });
  for (let part = 0; part < 12; part++) {
    const partId = `prt_big_${String(part).padStart(2, '0')}`;
    insertPart({
      messageId: 'msg_big',
      partId,
      created: 91,
      mutationCursor: 91,
      part: {
        id: partId,
        sessionID: kiloSessionId,
        messageID: 'msg_big',
        type: 'text',
        text: 'x'.repeat(400_000),
      },
    });
  }

  const page = readPage({ limit: 50, toolDisplay: 'preview' });
  expect(page.messages.map(item => item.info.id)).toEqual(['msg_first']);
  expect(page.nextCursor).not.toBeNull();
  const metadata = recorded.find(
    ({ query }) => /^\s*select\b/i.test(query) && query.includes('json_each(')
  );
  expect(metadata).toBeDefined();
  expect(metadata!.yielded).toBeGreaterThan(1);
  expect(metadata!.yielded).toBeLessThan(12);
});
