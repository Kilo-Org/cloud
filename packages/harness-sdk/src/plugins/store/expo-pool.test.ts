import { Effect, Layer } from 'effect';
import { expect, it } from 'vitest';
import { SessionStore, StoreError, type SessionStoreService } from '../../core/storage.js';
import { expoDriver, type ExpoDatabase } from './expo.js';
import type { SqlDriver } from './driver.js';
import { layerSqliteStore } from './sqlite.js';
import { probeTable, standIn } from './expo-fixture.js';
import { textOf } from '../../core/turn.js';

const session = { id: 'ses_1', system: 'sys', model: 'claude-opus-5', effort: 'high' } as const;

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

it('keeps at most four idle statements for one SQL text', async () => {
  const { database, open, prepared } = standIn();
  const driver = expoDriver(database);
  await probeTable(driver);
  const opened = open();
  const reads = prepared('SELECT a FROM probe');

  /* Six reads of one text in flight at once find no idle statement, so each of
     them prepares one; the two that come back past the cap are finalized. */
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
  /* Each failure finalized its statement rather than pooling one whose cursor
     state is unknown, so the retry prepared its own. */
  expect(failed.after).toBe(2);
  expect(failed.reread.map(textOf)).toEqual(['kept']);
  expect(open()).toBe(0);
});

it('finalizes what a call prepares after the store was released', async () => {
  const { database, open } = standIn();
  const driver = expoDriver(database);
  await driver('CREATE TABLE probe (a integer)', [], 'run');
  await driver.close?.();

  /* The store is gone, so nothing this call prepares may be kept: it runs, and
     the handle goes with it. */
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
      /* The migration set is a series of statements; the one after this fails
         the way a database that cannot migrate does. */
      return prepared > 3
        ? Promise.reject(new Error('the database refused the statement'))
        : database.prepareAsync(source);
    },
  };

  await expect(use(refusing, store => Effect.asVoid(store.read('ses_1')))).rejects.toBeDefined();

  expect(prepared).toBeGreaterThan(3);
  expect(open()).toBe(0);
});
