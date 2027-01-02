import { DatabaseSync } from 'node:sqlite';
import { Duration, Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import { EFFORTS } from '../../core/model.js';
import { SessionStore, type SessionStoreService } from '../../core/storage.js';
import { migrations } from './migrations.js';
import { layerNodeStore } from './node.js';
import { assertParts } from './rows.js';
import {
  textOf,
  TURN_PART_KINDS,
  TURN_ROLES,
  type Turn,
  type TurnPart,
  type TurnPartKind,
} from '../../core/turn.js';

const database = (): DatabaseSync => new DatabaseSync(':memory:');

const use = <A, E>(
  db: DatabaseSync,
  run: (store: SessionStoreService) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(Effect.provide(Effect.flatMap(SessionStore, run), layerNodeStore(db)));

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5' };

/**
 * A database as an earlier build of this package left it: the migrations up to
 * that version applied, and `user_version` saying so.
 *
 * It is always one behind, whatever the newest migration is, so this test
 * covers the migration being added rather than one that was added once.
 */
const oneVersionBehind = (): { readonly db: DatabaseSync; readonly version: number } => {
  const db = database();
  const version = migrations.length - 1;
  for (const statement of migrations.slice(0, version).flat()) {
    db.prepare(statement).run();
  }
  db.prepare(`PRAGMA user_version = ${String(version)}`).run();
  return { db, version };
};

/**
 * The migration that matters is the one applied to a database that already
 * holds something. `check:migrations` proves the SQL matches the schema; only
 * this proves the SQL can be applied to a conversation somebody already had.
 */
it('migrates a database that already holds a conversation, and keeps it', async () => {
  const { db, version } = oneVersionBehind();
  db.prepare('INSERT INTO sessions (id, system, model) VALUES (?, ?, ?)').run(
    'ses_1',
    'sys',
    'claude-opus-5'
  );
  db.prepare('INSERT INTO turns (id, session_id, role) VALUES (?, ?, ?)').run(
    'trn_1',
    'ses_1',
    'user'
  );
  db.prepare('INSERT INTO parts (id, turn_id, session_id, kind, body) VALUES (?, ?, ?, ?, ?)').run(
    'prt_1',
    'trn_1',
    'ses_1',
    'text',
    'hello'
  );

  const read = await use(db, store =>
    Effect.all({ options: store.read('ses_1'), turns: store.load('ses_1') })
  );

  expect(version).toBeLessThan(migrations.length);
  expect(db.prepare('PRAGMA user_version').all()).toEqual([{ user_version: migrations.length }]);
  expect(read.turns.map(textOf)).toEqual(['hello']);
  /* Whatever the newest migration added, an older row has no value for it, and
     absent is what the session was doing before the column existed. */
  expect(Option.getOrThrow(read.options)).toEqual({
    id: 'ses_1',
    system: 'sys',
    model: 'claude-opus-5',
  });
});

it('writes the columns the migration added to a session written before it', async () => {
  const { db } = oneVersionBehind();
  db.prepare('INSERT INTO sessions (id, system, model) VALUES (?, ?, ?)').run(
    'ses_1',
    'sys',
    'claude-opus-5'
  );

  const read = await use(db, store =>
    Effect.andThen(
      store.append({
        sessionId: 'ses_1',
        turns: [
          {
            id: 'trn_1',
            sessionId: 'ses_1',
            role: 'user',
            parts: [{ id: 'prt_1', kind: 'text', body: 'hello' }],
          },
        ],
        prompted: 12,
      }),
      store.read('ses_1')
    )
  );

  expect(Option.getOrThrow(read)).toMatchObject({ prompted: 12 });
});

it('leaves an already migrated database alone when it is opened again', async () => {
  const db = database();
  await use(db, () => Effect.void);
  await use(db, () => Effect.void);

  /* Every migration, applied once. A second open that re-ran them would throw
     on the first CREATE TABLE. */
  const versions = db.prepare('PRAGMA user_version').all();
  expect(versions).toEqual([{ user_version: migrations.length }]);
  expect(migrations.length).toBeGreaterThan(1);
});

it('indexes parts by turn on a database migrated from the previous version', async () => {
  const { db } = oneVersionBehind();
  await use(db, () => Effect.void);

  const indexes = db.prepare("PRAGMA index_list('parts')").all();
  expect(indexes).toContainEqual(expect.objectContaining({ name: 'parts_turn_id' }));
  const plan = db.prepare('EXPLAIN QUERY PLAN SELECT id FROM parts WHERE turn_id = ?').all('trn_1');
  expect(plan).toEqual([
    expect.objectContaining({ detail: 'SEARCH parts USING INDEX parts_turn_id (turn_id=?)' }),
  ]);
});

it('reads the turns back in the order they were appended', async () => {
  const db = database();
  const loaded = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      for (const [index, role] of (['user', 'assistant', 'user'] as const).entries()) {
        yield* store.append({
          sessionId: session.id,
          turns: [
            {
              id: `trn_${String(index)}`,
              sessionId: session.id,
              role,
              parts: [
                {
                  id: `prt_${String(`message ${String(index)}`)}`,
                  kind: 'text',
                  body: `message ${String(index)}`,
                },
              ],
            },
          ],
          prompted: 0,
        });
      }
      return yield* store.load(session.id);
    })
  );

  expect(loaded.map(textOf)).toEqual(['message 0', 'message 1', 'message 2']);
});

it('reads the parts of a turn back in the order they were written', async () => {
  /* The provider refuses a turn whose thinking blocks come back rearranged, so
     a store that reordered them would undo the ordering the session keeps. The
     read sorts on the part identifier, which is a ULID and so rises with the
     order the parts were made in. */
  const written = [
    { id: 'prt_0', kind: 'reasoning', body: 'before', signature: 'sig_one' },
    { id: 'prt_1', kind: 'redacted', body: 'ENCRYPTED' },
    { id: 'prt_2', kind: 'reasoning', body: 'after', signature: 'sig_two' },
    { id: 'prt_3', kind: 'text', body: 'said' },
  ] as const;
  const db = database();
  const loaded = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({
        sessionId: session.id,
        turns: [{ id: 'trn_0', sessionId: session.id, role: 'assistant', parts: written }],
        prompted: 0,
      });
      return yield* store.load(session.id);
    })
  );

  expect(loaded[0]?.parts).toEqual(written);
});

it('round-trips every part kind and optional field across write chunks', async () => {
  const db = database();
  const varied: readonly TurnPart[] = [
    { id: 'prt_000', kind: 'reasoning', body: 'plain' },
    { id: 'prt_001', kind: 'reasoning', body: 'signed', signature: 'sig_one' },
    { id: 'prt_002', kind: 'image', body: 'ZW5j', media: 'image/png' },
    { id: 'prt_003', kind: 'toolCall', body: '{}', callId: 'call_1', name: 'read' },
    { id: 'prt_004', kind: 'toolResult', body: 'ok', callId: 'call_1', failed: false },
    { id: 'prt_005', kind: 'toolResult', body: 'bad', callId: 'call_2', failed: true },
    { id: 'prt_006', kind: 'summary', body: 'sum' },
    { id: 'prt_007', kind: 'redacted', body: 'enc' },
  ];
  const filler: readonly TurnPart[] = Array.from({ length: 96 }, (_, index) => ({
    id: `prt_${String(index + varied.length).padStart(3, '0')}`,
    kind: 'text' as const,
    body: `filler ${String(index)}`,
  }));
  const parts = [...varied, ...filler];
  const written: readonly Turn[] = parts.map((part, index) => ({
    id: `trn_${String(index).padStart(3, '0')}`,
    sessionId: session.id,
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [part],
  }));

  const loaded = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns: written, prompted: 0 });
      return yield* store.load(session.id);
    })
  );

  expect(loaded).toEqual(written);
});

it('copies each inserted row once while splitting an exchange into chunks', async () => {
  class CountingRows<T> extends Array<T> {
    static copied = 0;

    override slice(start?: number, end?: number): CountingRows<T> {
      const result = super.slice(start, end);
      CountingRows.copied += result.length;
      return result;
    }
  }

  const db = database();
  const parts: readonly TurnPart[] = Array.from({ length: 129 }, (_, index) => ({
    id: `prt_${String(index).padStart(3, '0')}`,
    kind: 'text' as const,
    body: `row ${String(index)}`,
  }));
  const turns = new CountingRows<Turn>();
  turns.push({ id: 'trn_1', sessionId: session.id, role: 'user', parts });
  CountingRows.copied = 0;

  await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns, prompted: 0 });
    })
  );

  /* The turn row and each of the 129 part rows copied exactly once; re-slicing
     the tail each time would copy every remaining row again on every batch. */
  expect(CountingRows.copied).toBe(parts.length + 1);
});

it('rolls back every chunk of an exchange when a later part fails', async () => {
  const db = database();
  const result = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({
        sessionId: session.id,
        turns: [
          {
            id: 'trn_seed',
            sessionId: session.id,
            role: 'user',
            parts: [{ id: 'prt_seed', kind: 'text', body: 'seed' }],
          },
        ],
        prompted: 5,
      });
      const parts: readonly TurnPart[] = Array.from({ length: 33 }, (_, index) => ({
        id: index === 32 ? 'prt_seed' : `prt_bad_${String(index).padStart(2, '0')}`,
        kind: 'text' as const,
        body: `bad ${String(index)}`,
      }));
      const failed = yield* Effect.flip(
        store.append({
          sessionId: session.id,
          turns: [{ id: 'trn_bad', sessionId: session.id, role: 'assistant', parts }],
          prompted: 99,
        })
      );
      return {
        failed,
        loaded: yield* store.load(session.id),
        read: yield* store.read(session.id),
      };
    })
  );

  expect(result.failed).toMatchObject({ operation: 'append' });
  expect(result.loaded.map(turn => turn.id)).toEqual(['trn_seed']);
  expect(Option.getOrThrow(result.read)).toMatchObject({ prompted: 5 });
});

it('gives back the options a session was opened with, absent ones included', async () => {
  const db = database();
  const read = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create({ ...session, effort: 'high' });
      return yield* store.read(session.id);
    })
  );

  expect(Option.getOrThrow(read)).toEqual({
    id: 'ses_1',
    system: 'sys',
    model: 'claude-opus-5',
    effort: 'high',
  });
});

const durationInputs: readonly Duration.Input[] = [
  '5 seconds',
  1500,
  500_000_000n,
  [2, 500_000_000] as const,
  Duration.minutes(2),
  { seconds: 3, nanoseconds: 5 },
  'Infinity',
  '-Infinity',
  Duration.infinity,
  Duration.negativeInfinity,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
];

it('round-trips every session option, including every duration input form', async () => {
  const db = database();
  const stored = await use(db, store =>
    Effect.forEach(durationInputs, (inlineFor, index) =>
      Effect.gen(function* () {
        const id = `ses_${String(index)}`;
        yield* store.create({
          id,
          system: 'sys',
          model: 'claude-opus-5',
          effort: 'high',
          maxTokens: 512,
          compactAt: 0.75,
          summaryTokens: 128,
          tools: ['weather', 'question'],
          inlineFor,
          maxRounds: 6,
        });
        return Option.getOrThrow(yield* store.read(id));
      })
    )
  );

  for (const [index, input] of durationInputs.entries()) {
    const one = stored[index];
    expect(one).toMatchObject({
      system: 'sys',
      model: 'claude-opus-5',
      effort: 'high',
      maxTokens: 512,
      compactAt: 0.75,
      summaryTokens: 128,
      tools: ['weather', 'question'],
      maxRounds: 6,
    });
    expect(
      Duration.equals(
        Duration.fromInputUnsafe(one?.inlineFor ?? 0),
        Duration.fromInputUnsafe(input)
      )
    ).toBe(true);
  }
});

it('refuses a persisted inline duration it cannot parse', async () => {
  const db = database();
  await use(db, store =>
    Effect.andThen(store.create({ ...session, inlineFor: 5000 }), store.read(session.id))
  );
  db.prepare('UPDATE sessions SET inline_for = ? WHERE id = ?').run('not a duration', session.id);

  const failed = await use(db, store => Effect.flip(store.read(session.id)));

  expect(failed).toMatchObject({ operation: 'read' });
});

it('refuses a persisted option the schema cannot explain', async () => {
  const db = database();
  await use(db, store =>
    Effect.andThen(store.create({ ...session, compactAt: 0.8 }), store.read(session.id))
  );
  db.prepare('UPDATE sessions SET compact_at = ? WHERE id = ?').run('broken', session.id);

  const failed = await use(db, store => Effect.flip(store.read(session.id)));

  expect(failed).toMatchObject({ operation: 'read' });
  expect(String(failed.cause)).toContain('compactAt');
});

it('stores every canonical effort level', async () => {
  const db = database();
  const stored = await use(db, store =>
    Effect.gen(function* () {
      const efforts: string[] = [];
      for (const [index, effort] of EFFORTS.entries()) {
        const id = `ses_effort_${String(index)}`;
        yield* store.create({ ...session, id, effort });
        const read = Option.getOrThrow(yield* store.read(id));
        efforts.push(read.effort ?? '');
      }
      return efforts;
    })
  );

  expect(stored).toEqual([...EFFORTS]);
});

it('stores every canonical turn role and part kind', async () => {
  const db = database();
  let nextPart = 0;
  const partFor = (kind: TurnPartKind): TurnPart => {
    const id = `prt_${String(nextPart++)}`;
    switch (kind) {
      case 'image': {
        return { id, kind, body: 'ZW5j', media: 'image/png' };
      }
      case 'toolCall': {
        return { id, kind, body: '{}', callId: 'call_1', name: 'read' };
      }
      case 'toolResult': {
        return { id, kind, body: 'ok', callId: 'call_1', failed: false };
      }
      case 'reasoning': {
        return { id, kind, body: 'thought' };
      }
      case 'text':
      case 'summary':
      case 'redacted': {
        return { id, kind, body: 'said' };
      }
    }
  };
  const written: readonly Turn[] = [
    ...TURN_ROLES.map((role, index) => ({
      id: `trn_${String(index)}`,
      sessionId: session.id,
      role,
      parts: [partFor('text')],
    })),
    {
      id: `trn_${String(TURN_ROLES.length)}`,
      sessionId: session.id,
      role: TURN_ROLES[0],
      parts: TURN_PART_KINDS.map(partFor),
    },
  ];
  const loaded = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns: written, prompted: 0 });
      return yield* store.load(session.id);
    })
  );

  expect(loaded).toEqual(written);
});

it('answers with nothing for a session it has never heard of', async () => {
  const read = await use(database(), store => store.read('ses_missing'));

  expect(Option.isNone(read)).toBe(true);
});

it('refuses a turn whose session was never created', async () => {
  const failed = await use(database(), store =>
    store
      .append({
        sessionId: 'ses_missing',
        turns: [
          {
            id: 'trn_1',
            sessionId: 'ses_missing',
            role: 'user',
            parts: [{ id: `prt_${String('hello')}`, kind: 'text', body: 'hello' }],
          },
        ],
        prompted: 0,
      })
      .pipe(Effect.flip)
  );

  expect(failed).toMatchObject({ operation: 'append' });
});

it('refuses a row the schema cannot explain rather than handing it back', async () => {
  const db = database();
  await use(db, store =>
    Effect.andThen(
      store.create(session),
      store.append({
        sessionId: session.id,
        turns: [{ id: 'trn_1', sessionId: session.id, role: 'user', parts: [] }],
        prompted: 0,
      })
    )
  );
  db.prepare('INSERT INTO parts (id, turn_id, session_id, kind, body) VALUES (?, ?, ?, ?, ?)').run(
    'prt_1',
    'trn_1',
    session.id,
    'banana',
    'hello'
  );

  const failed = await use(db, store => Effect.flip(store.load(session.id)));

  /* The cause is named, so a validator that has silently stopped running
     cannot pass this test by failing for some other reason. */
  expect(failed).toMatchObject({ operation: 'load' });
  expect(String(failed.cause)).toContain('invalid type on $input[0].kind');
});

it('refuses a part row whose session identifier is not a string', () => {
  // oxlint-disable-next-line unicorn/no-null -- SQLite rows spell absent columns as null
  const empty = null;
  const row = {
    id: 'prt_1',
    turnId: 'trn_1',
    sessionId: 42,
    kind: 'text',
    body: 'hello',
    media: empty,
    signature: empty,
    callId: empty,
    name: empty,
    failed: empty,
  };

  expect(() => assertParts([row])).toThrow('invalid type on $input[0].sessionId');
});

it('keeps two sessions apart', async () => {
  const db = database();
  const loaded = await use(db, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.create({ ...session, id: 'ses_2' });
      yield* store.append({
        sessionId: 'ses_1',
        turns: [
          {
            id: 'trn_1',
            sessionId: 'ses_1',
            role: 'user',
            parts: [{ id: `prt_${String('first')}`, kind: 'text', body: 'first' }],
          },
        ],
        prompted: 0,
      });
      yield* store.append({
        sessionId: 'ses_2',
        turns: [
          {
            id: 'trn_2',
            sessionId: 'ses_2',
            role: 'user',
            parts: [{ id: `prt_${String('second')}`, kind: 'text', body: 'second' }],
          },
        ],
        prompted: 0,
      });
      return yield* store.load('ses_2');
    })
  );

  expect(loaded.map(textOf)).toEqual(['second']);
});

/** The layer builds the store once, so a driver that cannot migrate fails there. */
it('fails when the layer is built, not when a question is asked', async () => {
  const db = database();
  db.exec('CREATE TABLE sessions (wrong text)');

  const failed = await Effect.runPromise(
    Effect.flip(Effect.scoped(Layer.build(layerNodeStore(db))))
  );

  expect(failed).toMatchObject({ operation: 'create' });
});
