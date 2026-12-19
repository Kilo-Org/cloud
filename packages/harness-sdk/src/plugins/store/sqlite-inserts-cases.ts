import { DatabaseSync } from 'node:sqlite';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, type SessionStoreService } from '../../core/storage.js';
import type { TurnPart } from '../../core/turn.js';
import type { SqlDriver, SqlMethod, SqlValue } from './driver.js';
import { layerSqliteStore } from './sqlite.js';

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5' };

const partColumns = [
  'id',
  'turn_id',
  'session_id',
  'kind',
  'body',
  'media',
  'signature',
  'call_id',
  'name',
  'failed',
] as const;

interface RecordedStatement {
  readonly sql: string;
  readonly params: readonly SqlValue[];
  readonly method: SqlMethod;
}

const recordingDriver = (
  db: DatabaseSync
): { readonly driver: SqlDriver; readonly statements: RecordedStatement[] } => {
  const statements: RecordedStatement[] = [];
  const driver: SqlDriver = Object.assign(
    (sql: string, params: readonly SqlValue[], method: SqlMethod) => {
      statements.push({ sql, params, method });
      if (method === 'run') {
        db.prepare(sql).run(...params);
        return Promise.resolve({ rows: [] });
      }
      const rows = db
        .prepare(sql)
        .all(...params)
        .map(Object.values);
      return Promise.resolve({ rows: method === 'get' ? (rows[0] ?? []) : rows });
    },
    { handle: db }
  );
  return { driver, statements };
};

const useDriver = <A, E>(
  driver: SqlDriver,
  run: (store: SessionStoreService) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(Effect.provide(Effect.flatMap(SessionStore, run), layerSqliteStore(driver)));

const insertColumns = (sql: string): readonly string[] => {
  const match = /^insert into "parts" \((?<columns>[^)]+)\)/i.exec(sql);
  const columns = match?.groups?.['columns'];
  if (columns === undefined) {
    throw new Error(`not a parts insert: ${sql}`);
  }
  return columns.split(',').map(column => column.trim().replaceAll('"', ''));
};

const placeholderCount = (sql: string): number => (sql.match(/\?/g) ?? []).length;

const partInsertsOf = (statements: readonly RecordedStatement[]): RecordedStatement[] =>
  statements.filter(statement => /^insert into "parts"/i.test(statement.sql));

const expectCanonicalPartInsert = (insert: RecordedStatement, rows: number): void => {
  expect(insertColumns(insert.sql)).toEqual([...partColumns]);
  expect(placeholderCount(insert.sql)).toBe(partColumns.length * rows);
};

const expectBoundedPartInsert = (insert: RecordedStatement): void => {
  expectCanonicalPartInsert(insert, insert.params.length / partColumns.length);
  expect(insert.params.length).toBeLessThanOrEqual(640);
  expect(insert.params.length).toBeGreaterThan(0);
  expect(insert.params.length % partColumns.length).toBe(0);
};

const expectTurnInserts = (turnInserts: readonly RecordedStatement[]): void => {
  for (const insert of turnInserts) {
    expect(insert.params.length).toBeLessThanOrEqual(192);
    expect(insert.params.length).toBe(placeholderCount(insert.sql));
  }
  expect(new Set(turnInserts.map(insert => insert.sql)).size).toBeLessThanOrEqual(7);
};

const expectChunkedInserts = (statements: readonly RecordedStatement[]): void => {
  const partInserts = partInsertsOf(statements);
  const turnInserts = statements.filter(statement => /^insert into "turns"/i.test(statement.sql));
  expect(partInserts.length).toBeGreaterThan(1);
  expect(turnInserts.length).toBeGreaterThan(1);
  expectTurnInserts(turnInserts);
  expect(new Set(partInserts.map(insert => insert.sql)).size).toBeLessThanOrEqual(7);
  for (const insert of partInserts) {
    expectBoundedPartInsert(insert);
  }
};

const textExchange = {
  sessionId: session.id,
  turns: [
    {
      id: 'trn_1',
      sessionId: session.id,
      role: 'user' as const,
      parts: [{ id: 'prt_1', kind: 'text' as const, body: 'hello' }],
    },
  ],
  prompted: 0,
};

const partBuilders: readonly ((id: string) => TurnPart)[] = [
  id => ({ id, kind: 'text', body: 'plain text' }),
  id => ({ id, kind: 'summary', body: 'summary' }),
  id => ({ id, kind: 'reasoning', body: 'with signature', signature: 'sig_one' }),
  id => ({ id, kind: 'reasoning', body: 'without signature' }),
  id => ({ id, kind: 'redacted', body: 'ENCRYPTED' }),
  id => ({ id, kind: 'image', body: 'base64', media: 'image/png' }),
  id => ({ id, kind: 'toolCall', body: '{"a":1}', callId: 'call_1', name: 'read' }),
  id => ({ id, kind: 'toolResult', body: 'ok', callId: 'call_1', failed: false }),
  id => ({ id, kind: 'toolResult', body: 'bad', callId: 'call_2', failed: true }),
];

const samplePart = (index: number, id: string): TurnPart => {
  const builder = partBuilders[index % partBuilders.length];
  if (builder === undefined) {
    throw new Error(`no part builder for ${String(index)}`);
  }
  return builder(id);
};

const largeExchange = () => {
  let partIndex = 0;
  return Array.from({ length: 130 }, (_, turnIndex) => ({
    id: `trn_${String(turnIndex).padStart(4, '0')}`,
    sessionId: session.id,
    role: turnIndex % 2 === 0 ? ('user' as const) : ('assistant' as const),
    parts: Array.from({ length: (turnIndex % 3) + 1 }, () => {
      const part = samplePart(partIndex, `prt_${String(partIndex).padStart(4, '0')}`);
      partIndex += 1;
      return part;
    }),
  }));
};

it('writes every nullable part column as a bound null when a part leaves it empty', async () => {
  const { driver, statements } = recordingDriver(new DatabaseSync(':memory:'));
  await useDriver(driver, store =>
    Effect.andThen(store.create(session), store.append(textExchange))
  );

  const inserts = partInsertsOf(statements);
  expect(inserts).toHaveLength(1);
  const [insert] = inserts;
  if (insert === undefined) {
    throw new Error('expected a parts insert');
  }
  expectCanonicalPartInsert(insert, 1);
  expect(insert.params).toEqual([
    'prt_1',
    'trn_1',
    session.id,
    'text',
    'hello',
    null,
    null,
    null,
    null,
    null,
  ]);
});

it('chunks large exchanges and round-trips every part kind within bind limits', async () => {
  const { driver, statements } = recordingDriver(new DatabaseSync(':memory:'));
  const written = largeExchange();
  const loaded = await useDriver(driver, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns: written, prompted: 3 });
      return yield* store.load(session.id);
    })
  );

  expect(loaded).toEqual(written);
  expectChunkedInserts(statements);
});
