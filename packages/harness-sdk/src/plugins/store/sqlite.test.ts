import { DatabaseSync } from 'node:sqlite';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, type SessionStoreService } from '../../core/storage.js';
import { layerNodeStore } from './node.js';
import { textOf, type Turn, type TurnPart } from '../../core/turn.js';

const database = (): DatabaseSync => new DatabaseSync(':memory:');

const use = <A, E>(
  db: DatabaseSync,
  run: (store: SessionStoreService) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(Effect.provide(Effect.flatMap(SessionStore, run), layerNodeStore(db)));

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5' };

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

it('round-trips every part kind through the store', async () => {
  const written: readonly TurnPart[] = [
    { id: 'prt_000', kind: 'text', body: 'text' },
    { id: 'prt_001', kind: 'summary', body: 'summary' },
    { id: 'prt_002', kind: 'reasoning', body: 'thinking' },
    { id: 'prt_003', kind: 'reasoning', body: 'signed', signature: 'sig' },
    { id: 'prt_004', kind: 'redacted', body: 'opaque' },
    { id: 'prt_005', kind: 'image', body: 'base64', media: 'image/png' },
    { id: 'prt_006', kind: 'toolCall', body: '{}', callId: 'call_1', name: 'read' },
    { id: 'prt_007', kind: 'toolResult', body: 'ok', callId: 'call_1', failed: true },
  ];
  const loaded = await use(database(), store =>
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

it('keeps a multi-turn exchange larger than one insert batch intact', async () => {
  const written: readonly Turn[] = Array.from({ length: 40 }, (_, index): Turn => ({
    id: `trn_${String(index).padStart(3, '0')}`,
    sessionId: session.id,
    role: index % 2 === 0 ? 'user' : 'assistant',
    parts: [
      {
        id: `prt_${String(index).padStart(3, '0')}`,
        kind: 'text',
        body: `part ${String(index)}`,
      },
    ],
  }));
  const loaded = await use(database(), store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({ sessionId: session.id, turns: written, prompted: 7 });
      return yield* store.load(session.id);
    })
  );

  expect(loaded).toEqual(written);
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
