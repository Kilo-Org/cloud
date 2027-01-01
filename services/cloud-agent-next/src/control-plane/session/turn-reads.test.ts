import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import migrations from './drizzle/migrations.js';
import { createSessionEventQueries } from './event-queries.js';
import type { SessionMessage } from './messages.js';
import { events } from './sqlite-schema.js';
import {
  storedConversationMessagePayloadSchema,
  storedEventEnvelopeSchema,
} from './stored-event-payload.js';
import { readTurnDigest } from './turn-reads.js';

const sessionId = 'workspace_turn_reads';
const kiloSessionId = 'ses_12345678901234567890123456';

type RecordedQuery = { sql: string; params: SQLInputValue[] };

async function fixture() {
  const sqlite = new DatabaseSync(':memory:');
  onTestFinished(() => sqlite.close());
  const recorded: RecordedQuery[] = [];
  const storage = {
    sql: {
      exec(query: string, ...params: SQLInputValue[]) {
        recorded.push({ sql: query, params });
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
  const queries = createSessionEventQueries(db, storage);
  let mutationCursor = 0;

  const insertNativeMessage = (input: {
    messageId: string;
    role: 'user' | 'assistant';
    text: string;
    created: number;
    parentID?: string;
    session?: string;
    kiloSession?: string;
  }): number => {
    const message =
      input.role === 'user'
        ? { id: input.messageId, type: 'user', time: { created: input.created }, text: input.text }
        : {
            id: input.messageId,
            type: 'assistant',
            time: { created: input.created, completed: input.created + 1 },
            content: [{ type: 'text', text: input.text }],
          };
    const payload = JSON.stringify({
      type: 'conversation.message.updated',
      event: 'conversation.message.updated',
      properties: {
        sessionID: input.kiloSession ?? kiloSessionId,
        source: {
          version: 'v2',
          session: {
            id: input.kiloSession ?? kiloSessionId,
            location: { directory: '/workspace/app' },
            time: { created: 1, updated: 2 },
          },
        },
        message,
        ...(input.parentID === undefined ? {} : { parentID: input.parentID }),
      },
    });
    return db
      .insert(events)
      .values({
        execution_id: '',
        session_id: input.session ?? sessionId,
        stream_event_type: 'kilocode',
        payload,
        timestamp: input.created,
        entity_id: `message/${input.messageId}`,
        mutation_cursor: ++mutationCursor,
      })
      .returning({ id: events.id })
      .get().id;
  };

  const controlMessage = (
    messageId: string,
    prompt = 'prompt',
    settlement?: SessionMessage['settlement']
  ): SessionMessage => ({
    messageId,
    intent: {
      messageId,
      agent: { mode: 'code', model: 'kilo/fake-deterministic' },
      turn: { type: 'prompt', prompt },
    },
    state: 'accepted',
    createdAt: 1,
    acceptedAt: 2,
    settledAt: null,
    reason: null,
    ...(settlement === undefined ? {} : { settlement }),
  });

  const read = (input: {
    messageId: string;
    prompt?: string;
    laterMessageIds?: Iterable<string>;
    settlement?: SessionMessage['settlement'];
  }) => {
    const fetchCalls: string[] = [];
    const digest = readTurnDigest({
      db,
      storage,
      queries: {
        findByEntityId(entityId: string) {
          fetchCalls.push(entityId);
          return queries.findByEntityId(entityId);
        },
      },
      sessionId,
      kiloSessionId,
      message: controlMessage(input.messageId, input.prompt, input.settlement),
      laterMessageIds: input.laterMessageIds ?? [],
      max: 6000,
    });
    const boundaryQueries = recorded.filter(
      entry =>
        /\bin\s*\(/i.test(entry.sql) &&
        /entity_id/i.test(entry.sql) &&
        /from\s+"?events"?/i.test(entry.sql)
    );
    return { digest, fetchCalls, boundaryQueries };
  };

  return { db, insertNativeMessage, read, recorded, sqlite };
}

const entityIdsIn = (query: RecordedQuery): string[] =>
  query.params.filter(
    (param): param is string => typeof param === 'string' && param.startsWith('message/')
  );

describe('readTurnDigest', () => {
  it('reads the target message row once for the root message and turn start', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({
      messageId: 'msg_start',
      role: 'user',
      text: 'fix the build',
      created: 10,
    });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'first answer',
      created: 11,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_a2',
      role: 'assistant',
      text: 'second answer',
      created: 12,
      parentID: 'msg_start',
    });

    const { digest, fetchCalls, boundaryQueries } = read({ messageId: 'msg_start' });

    expect(digest.text.split('\n')).toEqual([
      'user: fix the build',
      'agent: first answer',
      'agent: second answer',
    ]);
    expect(fetchCalls.filter(id => id === 'message/msg_start')).toHaveLength(1);
    expect(boundaryQueries).toHaveLength(0);
  });

  it('falls back to the first answer parented to a missing or foreign target row', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({
      messageId: 'msg_fallback',
      role: 'assistant',
      text: 'recovered answer',
      created: 11,
      parentID: 'msg_missing',
    });

    const missing = read({ messageId: 'msg_missing', prompt: 'recover turn' });
    expect(missing.digest.text.split('\n')).toEqual([
      'user: recover turn',
      'agent: recovered answer',
    ]);
    expect(missing.fetchCalls.filter(id => id === 'message/msg_missing')).toHaveLength(1);

    insertNativeMessage({
      messageId: 'msg_foreign',
      role: 'user',
      text: 'foreign prompt',
      created: 10,
      session: 'workspace_other',
    });
    insertNativeMessage({
      messageId: 'msg_foreign_answer',
      role: 'assistant',
      text: 'local answer',
      created: 12,
      parentID: 'msg_foreign',
    });

    const foreign = read({ messageId: 'msg_foreign', prompt: 'local prompt' });
    expect(foreign.digest.text.split('\n')).toEqual(['user: local prompt', 'agent: local answer']);
    expect(foreign.digest.text).not.toContain('foreign prompt');
    expect(foreign.fetchCalls.filter(id => id === 'message/msg_foreign')).toHaveLength(1);
  });

  it('ignores malformed JSON message rows during fallback lookup', async () => {
    const { insertNativeMessage, read, recorded, sqlite } = await fixture();
    const insertMalformed = sqlite.prepare(
      `INSERT INTO events (execution_id, session_id, stream_event_type, payload, timestamp, entity_id, mutation_cursor)
       VALUES ('', ?, 'kilocode', ?, 1, ?, 0)`
    );
    insertMalformed.run(sessionId, '{', 'message/msg_malformed_1');
    insertMalformed.run(sessionId, '[', 'message/msg_malformed_2');
    insertMalformed.run(sessionId, 'not json', 'message/msg_malformed_3');
    insertNativeMessage({
      messageId: 'msg_valid_fallback',
      role: 'assistant',
      text: 'valid fallback answer',
      created: 11,
      parentID: 'msg_malformed_target',
    });

    const { digest } = read({ messageId: 'msg_malformed_target', prompt: 'recover turn' });

    expect(digest.text.split('\n')).toEqual(['user: recover turn', 'agent: valid fallback answer']);
    const turnStart = recorded.find(entry => /\border by\b.*\bid\b.*\basc\b/i.test(entry.sql));
    expect(turnStart?.sql).toContain('json_valid');
    expect(turnStart?.sql).toContain(`IS NOT NULL`);
  });

  it('selects the earliest valid answer for the root kilo session in fallback lookup', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({
      messageId: 'msg_foreign_kilo_answer',
      role: 'assistant',
      text: 'foreign kilo session answer',
      created: 9,
      parentID: 'msg_multi_target',
      kiloSession: 'ses_other',
    });
    insertNativeMessage({
      messageId: 'msg_first_answer',
      role: 'assistant',
      text: 'first valid answer',
      created: 11,
      parentID: 'msg_multi_target',
    });
    insertNativeMessage({
      messageId: 'msg_second_answer',
      role: 'assistant',
      text: 'second valid answer',
      created: 12,
      parentID: 'msg_multi_target',
    });

    const { digest } = read({ messageId: 'msg_multi_target', prompt: 'multi answer turn' });

    expect(digest.text.split('\n')).toEqual([
      'user: multi answer turn',
      'agent: first valid answer',
      'agent: second valid answer',
    ]);
  });

  it('looks up next-turn boundaries in payload-free chunks of at most 64 ids', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({ messageId: 'msg_start', role: 'user', text: 'turn start', created: 10 });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'inside turn',
      created: 11,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_boundary',
      role: 'user',
      text: 'next turn',
      created: 20,
    });
    insertNativeMessage({
      messageId: 'msg_a2',
      role: 'assistant',
      text: 'after boundary',
      created: 12,
      parentID: 'msg_start',
    });

    const laterMessageIds = [
      ...Array.from({ length: 100 }, (_, index) => `msg_missing_${index}`),
      'msg_boundary',
      ...Array.from({ length: 29 }, (_, index) => `msg_tail_${index}`),
    ];
    const { digest, fetchCalls, boundaryQueries } = read({
      messageId: 'msg_start',
      laterMessageIds,
    });

    expect(digest.text.split('\n')).toEqual(['user: turn start', 'agent: inside turn']);
    expect(fetchCalls).toEqual(['message/msg_start']);
    expect(boundaryQueries).toHaveLength(2);
    for (const query of boundaryQueries) {
      expect(entityIdsIn(query).length).toBeLessThanOrEqual(64);
      expect(query.params.length).toBeLessThanOrEqual(66);
      expect(query.sql).not.toContain('payload');
      const lowerSql = query.sql.toLowerCase();
      const selectList = query.sql
        .slice(lowerSql.indexOf('select') + 6, lowerSql.indexOf(' from '))
        .replaceAll('"', '')
        .replace(/\s+/g, ' ')
        .trim();
      expect(selectList).toBe('entity_id, id');
    }
    expect(boundaryQueries.flatMap(entityIdsIn)).toHaveLength(128);
  });

  it('stops querying chunks once the first matching later message is found', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({ messageId: 'msg_start', role: 'user', text: 'turn start', created: 10 });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'inside turn',
      created: 11,
      parentID: 'msg_start',
    });
    insertNativeMessage({ messageId: 'msg_boundary', role: 'user', text: 'next', created: 20 });

    const laterMessageIds = [
      ...Array.from({ length: 5 }, (_, index) => `msg_missing_${index}`),
      'msg_boundary',
      ...Array.from({ length: 124 }, (_, index) => `msg_tail_${index}`),
    ];
    const { digest, boundaryQueries } = read({ messageId: 'msg_start', laterMessageIds });

    expect(digest.text.split('\n')).toEqual(['user: turn start', 'agent: inside turn']);
    expect(boundaryQueries).toHaveLength(1);
    const [firstBoundary] = boundaryQueries;
    expect(firstBoundary).toBeDefined();
    if (firstBoundary !== undefined) expect(entityIdsIn(firstBoundary)).toHaveLength(64);
  });

  it('prefers the first matching later message in input order inside one batch', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({ messageId: 'msg_start', role: 'user', text: 'turn start', created: 10 });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'early answer',
      created: 11,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_early_row',
      role: 'user',
      text: 'early next',
      created: 20,
    });
    insertNativeMessage({
      messageId: 'msg_a2',
      role: 'assistant',
      text: 'between boundaries',
      created: 12,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_late_row',
      role: 'user',
      text: 'late next',
      created: 21,
    });

    const { digest, boundaryQueries } = read({
      messageId: 'msg_start',
      laterMessageIds: ['msg_late_row', 'msg_early_row'],
    });

    expect(boundaryQueries).toHaveLength(1);
    expect(digest.text.split('\n')).toEqual([
      'user: turn start',
      'agent: early answer',
      'agent: between boundaries',
    ]);
  });

  it('ignores foreign-session later-message rows and keeps the same input ordering', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({ messageId: 'msg_start', role: 'user', text: 'turn start', created: 10 });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'early answer',
      created: 11,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_foreign_later',
      role: 'user',
      text: 'other session later',
      created: 20,
      session: 'workspace_other',
    });
    insertNativeMessage({
      messageId: 'msg_a2',
      role: 'assistant',
      text: 'kept answer',
      created: 12,
      parentID: 'msg_start',
    });
    insertNativeMessage({
      messageId: 'msg_own_later',
      role: 'user',
      text: 'own next',
      created: 21,
    });

    const { digest, boundaryQueries } = read({
      messageId: 'msg_start',
      laterMessageIds: ['msg_foreign_later', 'msg_own_later'],
    });

    expect(boundaryQueries).toHaveLength(1);
    expect(digest.text.split('\n')).toEqual([
      'user: turn start',
      'agent: early answer',
      'agent: kept answer',
    ]);
  });

  it('uses the parentID covering index for turn start and the session index for answers', async () => {
    const { insertNativeMessage, read, recorded, sqlite } = await fixture();
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'answer',
      created: 11,
      parentID: 'msg_missing',
    });
    insertNativeMessage({
      messageId: 'msg_boundary',
      role: 'user',
      text: 'next turn',
      created: 20,
    });

    const plansFor = (statement: RecordedQuery) =>
      sqlite
        .prepare(`EXPLAIN QUERY PLAN ${statement.sql}`)
        .all(...statement.params)
        .map(row => String((row as { detail: unknown }).detail));

    for (const laterMessageIds of [[], ['msg_boundary']]) {
      recorded.length = 0;
      read({ messageId: 'msg_missing', prompt: 'turn start', laterMessageIds });
      const turnStart = recorded.find(entry => /\border by\b.*\bid\b.*\basc\b/i.test(entry.sql));
      const answers = recorded.filter(entry => /\border by\b.*\bid\b.*\bdesc\b/i.test(entry.sql));
      expect(turnStart).toBeDefined();
      expect(answers).toHaveLength(1);
      for (const statement of [turnStart!, ...answers]) {
        expect(statement.sql).toContain(`"entity_id" >= 'message/'`);
        expect(statement.sql).toContain(`"entity_id" < 'message0'`);
        const plan = plansFor(statement);
        expect(plan.length).toBeGreaterThan(0);
        expect(plan.some(detail => detail.includes('TEMP B-TREE'))).toBe(false);
        expect(plan.some(detail => detail.includes('events_entity_id_unique'))).toBe(false);
        expect(plan.some(detail => detail === 'SCAN events')).toBe(false);
      }
      const turnStartPlan = plansFor(turnStart!);
      expect(
        turnStartPlan.some(detail =>
          detail.includes('USING COVERING INDEX idx_events_messages_parent_id')
        )
      ).toBe(true);
      expect(turnStartPlan.some(detail => detail.includes('idx_events_messages_session_id'))).toBe(
        false
      );
      for (const answer of answers) {
        const answerPlan = plansFor(answer);
        expect(
          answerPlan.some(detail => detail.includes('USING INDEX idx_events_messages_session_id'))
        ).toBe(true);
        expect(answerPlan.some(detail => detail.includes('idx_events_messages_parent_id'))).toBe(
          false
        );
      }
    }
  });

  it('decodes each stored native message row once and omits rows with another event literal', async () => {
    const { insertNativeMessage, read, db } = await fixture();
    insertNativeMessage({ messageId: 'msg_start', role: 'user', text: 'turn start', created: 10 });
    insertNativeMessage({
      messageId: 'msg_a1',
      role: 'assistant',
      text: 'inside turn',
      created: 11,
      parentID: 'msg_start',
    });
    db.insert(events)
      .values({
        execution_id: '',
        session_id: sessionId,
        stream_event_type: 'kilocode',
        payload: JSON.stringify({
          type: 'conversation.message.updated',
          event: 'message.updated',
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
            message: {
              id: 'msg_bad_literal',
              type: 'assistant',
              time: { created: 12, completed: 13 },
              content: [{ type: 'text', text: 'wrong literal' }],
            },
            parentID: 'msg_start',
          },
        }),
        timestamp: 12,
        entity_id: 'message/msg_bad_literal',
        mutation_cursor: 99,
      })
      .run();

    const payloadParse = vi.spyOn(storedConversationMessagePayloadSchema, 'safeParse');
    const envelopeParse = vi.spyOn(storedEventEnvelopeSchema, 'safeParse');
    try {
      const { digest } = read({ messageId: 'msg_start' });
      expect(digest.text.split('\n')).toEqual(['user: turn start', 'agent: inside turn']);
      expect(payloadParse).toHaveBeenCalledTimes(3);
      expect(envelopeParse).not.toHaveBeenCalled();
    } finally {
      payloadParse.mockRestore();
      envelopeParse.mockRestore();
    }
  });

  it('keeps the settled batch answer path when the turn has no stored answers', async () => {
    const { insertNativeMessage, read } = await fixture();
    insertNativeMessage({
      messageId: 'msg_shared',
      role: 'assistant',
      text: 'shared answer',
      created: 15,
      parentID: 'msg_later',
    });

    const { digest, fetchCalls } = read({
      messageId: 'msg_start',
      prompt: 'batch prompt',
      settlement: { assistantMessageId: 'msg_shared' },
    });

    expect(digest.text).toContain('user: batch prompt');
    expect(digest.text).toContain('agent: shared answer');
    expect(digest.text).toContain('note: answered together with a later message');
    expect(fetchCalls.filter(id => id === 'message/msg_start')).toHaveLength(1);
  });
});
