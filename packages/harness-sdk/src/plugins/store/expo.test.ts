import { setTimeout as delay } from 'node:timers/promises';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, type SessionStoreService } from '../../core/storage.js';
import { expoDriver, type ExpoDatabase } from './expo.js';
import { layerSqliteStore } from './sqlite.js';
import { standIn } from './expo-fixture.js';
import { textOf } from '../../core/turn.js';

/** The double in `expo-fixture.ts` keeps the two rules expo-sqlite keeps. */

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5', effort: 'high' } as const;

/**
 * Runs against the store and closes its layer afterwards, so a test can check
 * what a release left behind. `Layer.build` is what gives the release a scope;
 * the layer's finalizer is what finalizes the statements the driver kept.
 */
const use = <A, E>(
  database: ExpoDatabase,
  run: (store: SessionStoreService) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(Layer.build(layerSqliteStore(expoDriver(database))), context =>
        Effect.provide(Effect.flatMap(SessionStore, run), context)
      )
    )
  );

/** The row counts of each prepared INSERT for one table, one entry per shape. */
const insertBatchRows = (sqls: readonly string[], table: string, columns: number): number[] =>
  sqls
    .filter(sql => sql.startsWith(`insert into "${table}" (`))
    .map(sql => (sql.match(/\?/g) ?? []).length / columns)
    .sort((one, two) => one - two);

const oneTurn = (id: string, body: string, prompted: number) => ({
  sessionId: id,
  turns: [
    {
      id: `trn_${id}_${body}`,
      sessionId: id,
      role: 'user' as const,
      parts: [{ id: `prt_${id}_${body}`, kind: 'text' as const, body }],
    },
  ],
  prompted,
});

it('carries a session and its turns through the Expo shape', async () => {
  const { database } = standIn();

  const read = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append(oneTurn('ses_1', 'hello', 0));
      yield* store.append(oneTurn('ses_1', 'hi', 41));
      return { options: yield* store.read('ses_1'), turns: yield* store.load('ses_1') };
    })
  );

  expect(read.options).toMatchObject({ _tag: 'Some', value: { ...session, prompted: 41 } });
  expect(read.turns.map(textOf)).toEqual(['hello', 'hi']);
});

it('prepares each SQL text once and runs it again for the next load', async () => {
  const { database, prepared } = standIn();
  const counts: number[] = [];

  const loaded = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append(oneTurn('ses_1', 'hello', 1));
      const first = yield* store.load('ses_1');
      counts.push(prepared('from "parts"'));
      const second = yield* store.load('ses_1');
      counts.push(prepared('from "parts"'));
      return [first, second] as const;
    })
  );

  expect(loaded[1].map(textOf)).toEqual(loaded[0].map(textOf));
  expect(counts[0]).toBeGreaterThan(0);
  expect(counts[1]).toBe(counts[0]);
});

it('keeps prepared statements bounded as exchanges change shape and size', async () => {
  const { database, prepared, sqls } = standIn();
  const partKinds = [
    { kind: 'text', body: 'text' },
    { kind: 'summary', body: 'summary' },
    { kind: 'reasoning', body: 'thinking' },
    { kind: 'reasoning', body: 'signed', signature: 'sig' },
    { kind: 'redacted', body: 'opaque' },
    { kind: 'image', body: 'base64', media: 'image/png' },
    { kind: 'toolCall', body: '{}', callId: 'call_1', name: 'read' },
    { kind: 'toolResult', body: 'ok', callId: 'call_1', failed: false },
  ] as const;
  const pad = (value: number): string => String(value).padStart(2, '0');

  const loaded = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      for (const turnsCount of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20, 40]) {
        yield* store.append({
          sessionId: session.id,
          turns: Array.from({ length: turnsCount }, (_, turnIndex) => {
            const draft = partKinds[(turnsCount + turnIndex) % partKinds.length] ?? partKinds[0];
            const key = `${pad(turnsCount)}_${pad(turnIndex)}`;
            return {
              id: `trn_${key}`,
              sessionId: session.id,
              role: 'assistant' as const,
              parts: [{ id: `prt_${key}`, ...draft }],
            };
          }),
          prompted: turnsCount,
        });
      }
      return yield* store.load(session.id);
    })
  );

  expect(loaded).toHaveLength(115);
  expect(loaded.flatMap(turn => turn.parts)).toHaveLength(115);
  expect(prepared('insert into "turns"')).toBe(6);
  expect(prepared('insert into "parts"')).toBe(6);

  /* Every configured batch shape was prepared, and nothing else: one INSERT
     text per batch size, with the rows spilling into the next smaller size. */
  expect(insertBatchRows(sqls(), 'turns', 3)).toEqual([1, 2, 4, 8, 16, 32]);
  expect(insertBatchRows(sqls(), 'parts', 10)).toEqual([1, 2, 4, 8, 16, 32]);
});

it('prepares one insert statement for sessions regardless of optional fields', async () => {
  const { database, prepared, sqls } = standIn();
  const created = [
    { id: 'ses_minimal', system: 'sys', model: 'claude-opus-5' },
    { id: 'ses_effort', system: 'sys', model: 'claude-opus-5', effort: 'high' as const },
    {
      id: 'ses_full',
      system: 'sys',
      model: 'claude-opus-5',
      effort: 'low' as const,
      maxTokens: 1024,
      prompted: 0,
      tools: ['read', 'write'],
    },
    { id: 'ses_empty_tools', system: 'sys', model: 'claude-opus-5', maxTokens: 512, tools: [] },
  ];

  const read = await use(database, store =>
    Effect.gen(function* () {
      for (const item of created) {
        yield* store.create(item);
      }
      return yield* Effect.all(created.map(item => store.read(item.id)));
    })
  );

  expect(prepared('insert into "sessions"')).toBe(1);
  expect(insertBatchRows(sqls(), 'sessions', 7)).toEqual([1]);
  expect(read.map(Option.getOrThrow)).toEqual([
    { id: 'ses_minimal', system: 'sys', model: 'claude-opus-5' },
    { id: 'ses_effort', system: 'sys', model: 'claude-opus-5', effort: 'high' },
    {
      id: 'ses_full',
      system: 'sys',
      model: 'claude-opus-5',
      effort: 'low',
      maxTokens: 1024,
      prompted: 0,
      tools: ['read', 'write'],
    },
    { id: 'ses_empty_tools', system: 'sys', model: 'claude-opus-5', maxTokens: 512 },
  ]);
});

it('runs two reads of one SQL text at once without either losing its rows', async () => {
  const { database, open, prepared } = standIn();

  const result = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.create({ ...session, id: 'ses_2' });
      yield* store.append(oneTurn('ses_1', 'first', 0));
      yield* store.append(oneTurn('ses_2', 'second', 0));
      /* One load first, so the pool holds a statement for each scan and the
         two concurrent reads have to decide between sharing it and preparing
         another. Sharing one cursor is what the double refuses. */
      yield* store.load('ses_1');
      const warmed = prepared('from "turns"');
      const [one, two] = yield* Effect.all([store.load('ses_1'), store.load('ses_2')], {
        concurrency: 'unbounded',
      });
      return { one, two, warmed, after: prepared('from "turns"') };
    })
  );

  expect(result.one.map(textOf)).toEqual(['first']);
  expect(result.two.map(textOf)).toEqual(['second']);
  expect(result.after).toBeGreaterThan(result.warmed);
  expect(open()).toBe(0);
});

it('keeps a write out of a read that is between its run and its rows', async () => {
  const { database, parkReads, wroteDuringRead } = standIn({ probe: true });
  const driver = expoDriver(database);

  /* The read is held exactly where the adapter yields: its statement has run
     and its rows are not taken yet, which is the window a write would land in
     without the connection gate. */
  const parked = parkReads();
  const read = driver('SELECT a FROM probe', [], 'all');
  await parked.reached;
  const write = driver('INSERT INTO probe VALUES (2)', [], 'run');
  await delay(0);
  parked.release();
  const [rows] = await Promise.all([read, write]);

  expect({ rows: rows.rows, wrote: wroteDuringRead() }).toEqual({ rows: [[1]], wrote: false });
});

it('answers no session for an id it never stored', async () => {
  const { database, open } = standIn();
  const found = await use(database, store => store.read('ses_missing'));
  expect(found).toMatchObject({ _tag: 'None' });
  expect(open()).toBe(0);
});
