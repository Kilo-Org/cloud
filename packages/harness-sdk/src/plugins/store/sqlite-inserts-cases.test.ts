import { DatabaseSync } from 'node:sqlite';
import { Effect, Option } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, type SessionStoreService, type StoredSession } from '../../core/storage.js';
import type { Turn, TurnPart } from '../../core/turn.js';
import type { SqlDriver, SqlMethod, SqlValue } from './driver.js';
import { layerSqliteStore } from './sqlite.js';

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5' };

const tableColumns = {
  sessions: ['id', 'system', 'model', 'effort', 'max_tokens', 'prompted', 'tools'],
  parts: [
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
  ],
} as const;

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

const insertColumns = (sql: string, table: 'sessions' | 'parts'): readonly string[] => {
  const match = /^insert into "(?<table>[^"]+)" \((?<columns>[^)]+)\)/i.exec(sql);
  const columns = match?.groups?.['columns'];
  if (match?.groups?.['table'] !== table || columns === undefined) {
    throw new Error(`not a ${table} insert: ${sql}`);
  }
  return columns.split(',').map(column => column.trim().replaceAll('"', ''));
};

const placeholderCount = (sql: string): number => (sql.match(/\?/g) ?? []).length;

/** Every statement shape the chunker may emit: full chunks of 64 and powers of two below. */
const chunkRows = [1, 2, 4, 8, 16, 32, 64] as const;

const insertsInto = (
  statements: readonly RecordedStatement[],
  table: 'sessions' | 'turns' | 'parts'
): RecordedStatement[] =>
  statements.filter(s => s.sql.toLowerCase().startsWith(`insert into "${table}"`));

const expectCanonicalInsert = (
  insert: RecordedStatement,
  table: 'sessions' | 'parts',
  rows: number
): void => {
  const columns = tableColumns[table];
  expect(insertColumns(insert.sql, table)).toEqual([...columns]);
  expect(placeholderCount(insert.sql)).toBe(columns.length * rows);
};

const expectBoundedPartInsert = (insert: RecordedStatement): void => {
  const rows = insert.params.length / tableColumns.parts.length;
  expectCanonicalInsert(insert, 'parts', rows);
  expect(insert.params.length).toBeLessThanOrEqual(640);
  expect(insert.params.length).toBeGreaterThan(0);
  expect(insert.params.length % tableColumns.parts.length).toBe(0);
  expect(chunkRows).toContain(rows);
};

const expectTurnInserts = (turnInserts: readonly RecordedStatement[]): void => {
  for (const insert of turnInserts) {
    expect(insert.params.length).toBeLessThanOrEqual(192);
    expect(insert.params.length).toBe(placeholderCount(insert.sql));
    expect(insert.params.length % 3).toBe(0);
    expect(chunkRows).toContain(insert.params.length / 3);
  }
  expect(new Set(turnInserts.map(insert => insert.sql)).size).toBeLessThanOrEqual(7);
};

const expectChunkedInserts = (statements: readonly RecordedStatement[]): void => {
  const partInserts = insertsInto(statements, 'parts');
  const turnInserts = insertsInto(statements, 'turns');
  expect(partInserts.length).toBeGreaterThan(1);
  expect(turnInserts.length).toBeGreaterThan(1);
  expectTurnInserts(turnInserts);
  expect(new Set(partInserts.map(insert => insert.sql)).size).toBeLessThanOrEqual(7);
  partInserts.forEach(expectBoundedPartInsert);
};

const expectChunks = (statements: readonly RecordedStatement[], rows: readonly number[]): void => {
  const turnInserts = insertsInto(statements, 'turns');
  const partInserts = insertsInto(statements, 'parts');
  expect(turnInserts.map(insert => insert.params.length / 3)).toEqual(rows);
  expect(partInserts.map(insert => insert.params.length / tableColumns.parts.length)).toEqual(rows);
  for (const insert of turnInserts) {
    expect(insert.params.length).toBe(placeholderCount(insert.sql));
  }
  for (const insert of partInserts) {
    expectCanonicalInsert(insert, 'parts', insert.params.length / tableColumns.parts.length);
  }
};

const appendAndLoad = (written: readonly Turn[], prompted: number) => {
  const { driver, statements } = recordingDriver(new DatabaseSync(':memory:'));
  return useDriver(driver, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns: written, prompted });
      return yield* store.load(session.id);
    })
  ).then(loaded => ({ loaded, statements }));
};

const expectedPartParams = (part: TurnPart, turnId: string): readonly SqlValue[] => [
  part.id,
  turnId,
  session.id,
  part.kind,
  part.body,
  part.kind === 'image' ? part.media : null,
  part.kind === 'reasoning' ? (part.signature ?? null) : null,
  part.kind === 'toolCall' || part.kind === 'toolResult' ? part.callId : null,
  part.kind === 'toolCall' ? part.name : null,
  part.kind === 'toolResult' ? Number(part.failed) : null,
];

const fullSession: StoredSession = {
  ...session,
  id: 'ses_full',
  effort: 'medium',
  maxTokens: 2048,
  prompted: 7,
  tools: ['read', 'write'],
};

const sessionCases: readonly (readonly [StoredSession, readonly SqlValue[], StoredSession?])[] = [
  [{ ...session, id: 'ses_min' }, ['ses_min', 'sys', 'claude-opus-5', null, null, null, null]],
  [
    { ...session, id: 'ses_empty_tools', tools: [] },
    ['ses_empty_tools', 'sys', 'claude-opus-5', null, null, null, null],
    { ...session, id: 'ses_empty_tools' },
  ],
  [
    { ...session, id: 'ses_partial', effort: 'high', maxTokens: 4096 },
    ['ses_partial', 'sys', 'claude-opus-5', 'high', 4096, null, null],
  ],
  [fullSession, ['ses_full', 'sys', 'claude-opus-5', 'medium', 2048, 7, '["read","write"]']],
];

const turnsWithOneTextPart = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `trn_${String(index).padStart(4, '0')}`,
    sessionId: session.id,
    role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
    parts: [{ id: `prt_${String(index).padStart(4, '0')}`, kind: 'text' as const, body: 'text' }],
  }));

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

it('binds every empty nullable part column as null for every part kind', async () => {
  const { driver, statements } = recordingDriver(new DatabaseSync(':memory:'));
  const parts = partBuilders.map((build, index) => build(`prt_${String(index)}`));
  await useDriver(driver, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      for (const [index, part] of parts.entries()) {
        const turn = {
          id: `trn_${String(index)}`,
          sessionId: session.id,
          role: 'user' as const,
          parts: [part],
        };
        yield* store.append({ sessionId: session.id, turns: [turn], prompted: index });
      }
    })
  );

  const inserts = insertsInto(statements, 'parts');
  expect(inserts).toHaveLength(parts.length);
  parts.forEach((part, index) => {
    const insert = inserts[index];
    if (insert === undefined) {
      throw new Error(`expected a parts insert for ${part.kind}`);
    }
    expectCanonicalInsert(insert, 'parts', 1);
    expect(insert.params).toStrictEqual(expectedPartParams(part, `trn_${String(index)}`));
  });
});

it('binds every nullable session column as null across optional field shapes', async () => {
  const { driver, statements } = recordingDriver(new DatabaseSync(':memory:'));
  const loaded = await useDriver(driver, store =>
    Effect.gen(function* () {
      for (const [input] of sessionCases) {
        yield* store.create(input);
      }
      return yield* Effect.all(sessionCases.map(([input]) => store.read(input.id)));
    })
  );

  const inserts = insertsInto(statements, 'sessions');
  expect(inserts).toHaveLength(sessionCases.length);
  expect(new Set(inserts.map(insert => insert.sql)).size).toBe(1);
  sessionCases.forEach(([input, params, stored], index) => {
    const insert = inserts[index];
    if (insert === undefined) {
      throw new Error(`expected a sessions insert for ${input.id}`);
    }
    expectCanonicalInsert(insert, 'sessions', 1);
    expect(insert.params).toStrictEqual(params);
    expect(Option.getOrThrow(loaded[index] ?? Option.none())).toEqual(stored ?? input);
  });
});

it('splits an exchange into full chunks and every power-of-two remainder chunk', async () => {
  /* 191 = 64 + 64 + 32 + 16 + 8 + 4 + 2 + 1, so one exchange records every
     chunk shape the decomposition may emit, in order. */
  const written = turnsWithOneTextPart(191);
  const { loaded, statements } = await appendAndLoad(written, 0);
  expect(loaded).toEqual(written);
  expectChunks(statements, [64, 64, 32, 16, 8, 4, 2, 1]);
});

it('chunks large exchanges and round-trips every part kind within bind limits', async () => {
  const written = largeExchange();
  const { loaded, statements } = await appendAndLoad(written, 3);
  expect(loaded).toEqual(written);
  expectChunkedInserts(statements);
});

it('fills full chunks of 64 rows before splitting the remainder', async () => {
  /* 128 turns with one text part each: both tables divide evenly into two full
     chunks of 64, with no remainder to decompose. */
  const written = turnsWithOneTextPart(128);
  const { loaded, statements } = await appendAndLoad(written, 0);
  expect(loaded).toEqual(written);
  expectChunks(statements, [64, 64]);
});
