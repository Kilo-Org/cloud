import { setTimeout as delay } from 'node:timers/promises';
import { Effect, Fiber, Layer } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, StoreError, type SessionStoreService } from '../../core/storage.js';
import { expoDriver, layerExpoStore, type ExpoDatabase } from './expo.js';
import type { SqlDriver } from './driver.js';
import { probeTable, standIn } from './expo-fixture.js';
import { textOf, type TurnPart } from '../../core/turn.js';

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5', effort: 'high' } as const;

/** Runs against the store and releases its layer, so tests can inspect what was left behind. */
const use = <A, E>(
  database: ExpoDatabase,
  run: (store: SessionStoreService) => Effect.Effect<A, E>
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(Layer.build(layerExpoStore(database)), context =>
        Effect.provide(Effect.flatMap(SessionStore, run), context)
      )
    )
  );

const fillPools = async (driver: SqlDriver, sql: (i: number) => string): Promise<void> => {
  await Promise.all(Array.from({ length: 64 }, (_, i) => driver(sql(i), [], 'all')));
};
const checkLruEviction = async (
  driver: SqlDriver,
  sql: (i: number) => string,
  prepared: (holding: string) => number
): Promise<void> => {
  const cached = prepared('-- [0]');
  await driver(sql(0), [], 'all');
  await driver(sql(64), [], 'all');
  await driver(sql(0), [], 'all');
  expect(prepared('-- [0]')).toBe(cached);
  const before = prepared('-- [1]');
  await driver(sql(1), [], 'all');
  expect(prepared('-- [1]')).toBeGreaterThan(before);
};
const closeAndDrain = async (driver: SqlDriver, open: () => number): Promise<void> => {
  await driver.close?.();
  expect(open()).toBe(0);
};
const checkInflightEviction = async (
  driver: SqlDriver,
  parked: { readonly reached: Promise<void>; readonly release: () => void },
  inflight: Promise<{ readonly rows: unknown[] }>
): Promise<void> => {
  await parked.reached;
  await fillPools(driver, i => `SELECT a FROM probe -- [${i}]`);
  parked.release();
  const result = await inflight;
  expect(result.rows).toEqual([[1]]);
};
const commitParker = (database: ExpoDatabase) => {
  const state: { armed: boolean; reached?: () => void; until: Promise<void> } = {
    armed: false,
    until: Promise.resolve(),
  };
  const wrapped: ExpoDatabase = {
    prepareAsync: async sql => {
      const statement = await database.prepareAsync(sql);
      return {
        executeAsync: async params => {
          if (state.armed && sql.trim() === 'COMMIT') {
            state.armed = false;
            state.reached?.();
            await state.until;
          }
          return statement.executeAsync(params);
        },
        executeForRawResultAsync: params => statement.executeForRawResultAsync(params),
        finalizeAsync: () => statement.finalizeAsync(),
      };
    },
  };
  const park = () => {
    const hit = Promise.withResolvers<void>();
    const open = Promise.withResolvers<void>();
    state.armed = true;
    state.reached = hit.resolve;
    state.until = open.promise;
    return { reached: hit.promise, release: open.resolve };
  };
  return { database: wrapped, park };
};
const trackingDatabase = (database: ExpoDatabase, finalized: string[]): ExpoDatabase => {
  let refused = false;
  return {
    prepareAsync: async sql => {
      const statement = await database.prepareAsync(sql);
      return {
        executeAsync: params => statement.executeAsync(params),
        executeForRawResultAsync: params => statement.executeForRawResultAsync(params),
        finalizeAsync: async () => {
          finalized.push(sql);
          await statement.finalizeAsync();
          if (!refused && sql.includes('-- [target]')) {
            refused = true;
            throw new Error('finalize failed');
          }
        },
      };
    },
  };
};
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
const turnOf = (id: string, parts: readonly TurnPart[]) => ({
  id,
  sessionId: session.id,
  role: 'user' as const,
  parts,
});
const textPart = (id: string, body: string): TurnPart => ({ id, kind: 'text', body });
const variedPartSets: readonly (readonly TurnPart[])[] = [
  [
    { id: 'prt_4', kind: 'reasoning', body: 'plain' },
    { id: 'prt_5', kind: 'reasoning', body: 'signed', signature: 'sig' },
    { id: 'prt_6', kind: 'image', body: 'ZW5j', media: 'image/png' },
  ],
  [
    { id: 'prt_7', kind: 'toolCall', body: '{}', callId: 'call_1', name: 'tool' },
    { id: 'prt_8', kind: 'toolResult', body: 'ok', callId: 'call_1', failed: false },
    { id: 'prt_9', kind: 'summary', body: 'sum' },
  ],
  [
    { id: 'prt_10', kind: 'redacted', body: 'enc' },
    { id: 'prt_11', kind: 'toolResult', body: 'bad', callId: 'call_2', failed: true },
    { id: 'prt_12', kind: 'text', body: 'tail' },
  ],
];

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

it('reuses prepared writes across part kinds and exchange sizes', async () => {
  const { database, prepared } = standIn();

  const counts = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.append({
        sessionId: session.id,
        turns: [turnOf('trn_1', [textPart('prt_1', 'one')])],
        prompted: 0,
      });
      yield* store.append({
        sessionId: session.id,
        turns: [
          turnOf('trn_2', [textPart('prt_2', 'two')]),
          turnOf('trn_3', [textPart('prt_3', 'three')]),
        ],
        prompted: 0,
      });
      const turnsBefore = prepared('insert into "turns"');
      const partsBefore = prepared('insert into "parts"');
      for (const [index, parts] of variedPartSets.entries()) {
        const turns = parts.map((part, at) => turnOf(`trn_${String(index)}_${String(at)}`, [part]));
        yield* store.append({ sessionId: session.id, turns, prompted: index + 1 });
      }
      return {
        turnsBefore,
        partsBefore,
        turnsAfter: prepared('insert into "turns"'),
        partsAfter: prepared('insert into "parts"'),
      };
    })
  );

  expect(counts.turnsBefore).toBeGreaterThan(0);
  expect(counts.partsBefore).toBeGreaterThan(0);
  expect(counts.turnsAfter).toBe(counts.turnsBefore);
  expect(counts.partsAfter).toBe(counts.partsBefore);
});

it('writes power-of-two batches capped at 32 rows and reuses their statements', async () => {
  const { database, prepared } = standIn();
  const sizes = [1, 2, 3, 32, 64, 40, 16, 48];
  const counts: number[] = [];

  await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      for (const size of sizes) {
        const parts = Array.from({ length: size }, (_, index) =>
          textPart(`prt_${String(size)}_${String(index)}`, `body ${String(size)} ${String(index)}`)
        );
        yield* store.append({
          sessionId: session.id,
          turns: [turnOf(`trn_${String(size)}`, parts)],
          prompted: size,
        });
        counts.push(prepared('insert into "parts"'));
      }
    })
  );

  /* Each power-of-two shape through 32 is prepared once, and larger exchanges
     reuse those shapes instead of preparing a new one of their own. */
  expect(counts).toEqual([1, 2, 2, 3, 3, 4, 5, 5]);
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

it('runs two reads of one SQL text at once without either losing its rows', async () => {
  const { database, open, prepared } = standIn();

  const result = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      yield* store.create({ ...session, id: 'ses_2' });
      yield* store.append(oneTurn('ses_1', 'first', 0));
      yield* store.append(oneTurn('ses_2', 'second', 0));
      /* One load warms the pool so the concurrent reads cannot share one cursor. */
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

  /* Hold the read where the adapter yields, between its run and its rows. */
  const parked = parkReads();
  const read = driver('SELECT a FROM probe', [], 'all');
  await parked.reached;
  const write = driver('INSERT INTO probe VALUES (2)', [], 'run');
  await delay(0);
  parked.release();
  const [rows] = await Promise.all([read, write]);
  expect({ rows: rows.rows, wrote: wroteDuringRead() }).toEqual({ rows: [[1]], wrote: false });
});

it('keeps at most four idle statements for one SQL text', async () => {
  const { database, open, prepared } = standIn();
  const driver = expoDriver(database);
  await probeTable(driver);
  const opened = open();
  const reads = prepared('SELECT a FROM probe');

  /* Six concurrent reads each prepare; the two past the cap are finalized. */
  await Promise.all(Array.from({ length: 6 }, () => driver('SELECT a FROM probe', [], 'all')));

  expect(prepared('SELECT a FROM probe') - reads).toBe(6);
  expect(open() - opened).toBe(4);
  await driver.close?.();
  expect(open()).toBe(0);
});

it('bounds the pools to sixty-four SQL texts and evicts the least recently used', async () => {
  const { database, open, prepared } = standIn({ probe: true });
  const driver = expoDriver(database);
  const sql = (i: number) => `SELECT a FROM probe -- [${i}]`;

  await fillPools(driver, sql);
  expect(open()).toBe(64);
  await checkLruEviction(driver, sql, prepared);
  expect(open()).toBe(64);
  await closeAndDrain(driver, open);
});

it('finalizes an in-flight statement when its pool is evicted', async () => {
  const { database, open, parkReads } = standIn({ probe: true });
  const driver = expoDriver(database);
  const parked = parkReads();
  const inflight = driver('SELECT a FROM probe -- [inflight]', [], 'all');

  await checkInflightEviction(driver, parked, inflight);
  expect(open()).toBe(64);
  await closeAndDrain(driver, open);
});

it('finalizes the rest of an evicted pool when one statement refuses to finalize', async () => {
  const { database, open } = standIn({ probe: true });
  const finalized: string[] = [];
  const driver = expoDriver(trackingDatabase(database, finalized));
  const target = 'SELECT a FROM probe -- [target]';

  await Promise.all(Array.from({ length: 4 }, () => driver(target, [], 'all')));
  await Promise.all(
    Array.from({ length: 63 }, (_, i) => driver(`SELECT a FROM probe -- [${i}]`, [], 'all'))
  );
  await driver('SELECT a FROM probe -- [after]', [], 'all');

  expect(finalized.filter(sql => sql.includes('-- [target]'))).toHaveLength(4);
  expect(open()).toBe(64);
  await closeAndDrain(driver, open);
});

it('drops a statement that threw, and prepares another for the next call', async () => {
  const { database, prepared, open } = standIn();

  const failed = await use(database, store =>
    Effect.gen(function* () {
      yield* store.create(session);
      const first = yield* Effect.flip(store.append(oneTurn('ses_missing', 'lost', 0)));
      const second = yield* Effect.flip(store.append(oneTurn('ses_missing', 'lost again', 0)));
      const after = prepared('insert into "turns"');
      yield* store.append(oneTurn('ses_1', 'kept', 0));
      return { first, second, after, reread: yield* store.load('ses_1') };
    })
  );

  expect(failed.first).toBeInstanceOf(StoreError);
  expect(failed.first).toMatchObject({ operation: 'append' });
  expect(failed.second).toMatchObject({ operation: 'append' });
  /* A failure finalizes its statement, so the retry prepares its own. */
  expect(failed.after).toBe(2);
  expect(failed.reread.map(textOf)).toEqual(['kept']);
  expect(open()).toBe(0);
});

it('finalizes what a call prepares after the store was released', async () => {
  const { database, open } = standIn();
  const driver = expoDriver(database);
  await driver('CREATE TABLE probe (a integer)', [], 'run');
  await driver.close?.();

  /* The store is gone, so nothing this call prepares may be kept. */
  await driver('INSERT INTO probe VALUES (1)', [], 'run');
  const read = await driver('SELECT a FROM probe', [], 'all');

  expect(read.rows).toEqual([[1]]);
  expect(open()).toBe(0);
});

it('finalizes what it prepared for a build that failed', async () => {
  const { database, open } = standIn();
  let prepared = 0;
  const refusing: ExpoDatabase = {
    prepareAsync: (source: string) => {
      prepared += 1;
      /* The migration set fails partway, as a database that cannot migrate does. */
      return prepared > 3
        ? Promise.reject(new Error('the database refused the statement'))
        : database.prepareAsync(source);
    },
  };

  await expect(use(refusing, store => Effect.asVoid(store.read('ses_1')))).rejects.toBeDefined();

  expect(prepared).toBeGreaterThan(3);
  expect(open()).toBe(0);
});

it('keeps a concurrent load out of an append that is mid-transaction', async () => {
  const { database } = standIn();
  const parking = commitParker(database);
  let loadedBeforeCommit = false;

  const loaded = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(Layer.build(layerExpoStore(parking.database)), firstContext =>
        Effect.provide(
          Effect.flatMap(SessionStore, first =>
            Effect.flatMap(Layer.build(layerExpoStore(parking.database)), secondContext =>
              Effect.provide(
                Effect.flatMap(SessionStore, second =>
                  Effect.gen(function* () {
                    yield* first.create(session);
                    const parked = parking.park();
                    const appending = yield* Effect.forkChild(
                      first.append(oneTurn(session.id, 'written', 1))
                    );
                    yield* Effect.promise(() => parked.reached);
                    const loading = yield* Effect.forkChild(
                      Effect.tap(second.load(session.id), () =>
                        Effect.sync(() => {
                          loadedBeforeCommit = true;
                        })
                      )
                    );
                    yield* Effect.promise(() => delay(10));
                    const beforeCommit = loadedBeforeCommit;
                    parked.release();
                    yield* Fiber.join(appending);
                    return { beforeCommit, turns: yield* Fiber.join(loading) };
                  })
                ),
                secondContext
              )
            )
          ),
          firstContext
        )
      )
    )
  );

  expect(loaded.beforeCommit).toBeFalsy();
  expect(loaded.turns.map(textOf)).toEqual(['written']);
});

it('serializes concurrent stores that share one database handle', async () => {
  const { database } = standIn();
  const runStore = (id: string) =>
    use(database, store =>
      Effect.gen(function* () {
        yield* store.create({ ...session, id });
        yield* store.append(oneTurn(id, `said by ${id}`, 0));
        return yield* store.load(id);
      })
    );

  const loaded = await Promise.all([runStore('ses_1'), runStore('ses_2')]);
  expect(loaded.map(turns => turns.map(textOf))).toEqual([['said by ses_1'], ['said by ses_2']]);
});

it('answers no session for an id it never stored', async () => {
  const { database, open } = standIn();
  const found = await use(database, store => store.read('ses_missing'));
  expect(found).toMatchObject({ _tag: 'None' });
  expect(open()).toBe(0);
});
