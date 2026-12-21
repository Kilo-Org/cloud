import { describe, expect, it } from 'vitest';
import { serializeWorkerDb } from './serialized-worker-db.js';

function pause(ms = 5): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createFakeDb() {
  let active = 0;
  let maxActive = 0;
  const started: string[] = [];
  const events: string[] = [];

  const run = async (tag: string, fail = false): Promise<string> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    started.push(tag);
    events.push(`start:${tag}`);
    try {
      await pause();
      if (fail) throw new Error(`failed:${tag}`);
      return tag;
    } finally {
      active -= 1;
      events.push(`end:${tag}`);
    }
  };

  // Mirrors Drizzle's QueryPromise: `then` executes, while `catch`/`finally` delegate to `then`.
  const createQuery = (tag: string, fail = false) => {
    const query = {
      where: () => query,
      limit: () => query,
      returning: () => query,
      execute: () => run(tag, fail),
      then: (onFulfilled?: (value: string) => unknown, onRejected?: (reason: unknown) => unknown) =>
        run(tag, fail).then(onFulfilled, onRejected),
      catch: (onRejected?: (reason: unknown) => unknown) => query.then(undefined, onRejected),
      finally: (onFinally?: () => void) =>
        query.then(
          value => {
            onFinally?.();
            return value;
          },
          error => {
            onFinally?.();
            throw error;
          }
        ),
    };
    return query;
  };

  // Pending builders have no `then` until the next Drizzle step finishes the query.
  const createSelect = (tag: string, fail = false) => ({
    from: () => createQuery(tag, fail),
  });
  const createInsert = (tag: string) => ({
    values: () => createQuery(tag),
  });
  const createUpdate = (tag: string) => ({
    set: () => createQuery(tag),
  });
  // Mirrors Drizzle's PreparedQuery: a non-thenable object whose execute() returns a Promise.
  const createPrepared = (tag: string) => ({
    execute: () => run(tag),
  });

  const db = {
    select: (tag: string, fail = false) => createSelect(tag, fail),
    selectDistinct: (tag: string) => createSelect(tag),
    selectDistinctOn: (tag: string) => createSelect(tag),
    insert: createInsert,
    update: createUpdate,
    delete: (tag: string) => createQuery(tag),
    with: (..._queries: unknown[]) => ({
      select: (tag: string) => createSelect(tag),
      insert: createInsert,
      update: createUpdate,
      delete: (tag: string) => createQuery(tag),
    }),
    query: {
      findings: {
        findFirst: () => createQuery('query-find-first'),
        findMany: () => createQuery('query-find-many'),
      },
    },
    prepare: (tag: string) => createPrepared(tag),
    execute: (tag: string) => createQuery(tag),
    transaction: async (
      callback: (tx: { execute: (tag: string) => Promise<string> }) => Promise<string>
    ) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      events.push('transaction-start');
      const result = await callback({
        execute: async tag => {
          events.push(`transaction-query:${tag}`);
          return tag;
        },
      });
      await pause();
      events.push('transaction-end');
      active -= 1;
      return result;
    },
  };

  return {
    db,
    serialized: serializeWorkerDb(db as never) as unknown as typeof db,
    started,
    events,
    active: () => active,
    maxActive: () => maxActive,
  };
}

describe('serializeWorkerDb', () => {
  it('runs overlapping multi-step select builders one at a time in call order', async () => {
    const fake = createFakeDb();

    const results = await Promise.all([
      fake.serialized.select('first').from().where(),
      fake.serialized.select('second').from().where(),
    ]);

    expect(results).toEqual(['first', 'second']);
    expect(fake.started).toEqual(['first', 'second']);
    expect(fake.maxActive()).toBe(1);
  });

  it('serializes every Drizzle builder shape, including with() and query', async () => {
    const fake = createFakeDb();

    const queries = [
      fake.serialized.select('select').from().where(),
      fake.serialized.selectDistinct('select-distinct').from(),
      fake.serialized.selectDistinctOn('select-distinct-on').from(),
      fake.serialized.insert('insert').values(),
      fake.serialized.update('update').set().where(),
      fake.serialized.delete('delete').where().returning(),
      fake.serialized.with().select('with-select').from(),
      fake.serialized.query.findings.findFirst(),
      fake.serialized.query.findings.findMany(),
      fake.serialized.execute('execute'),
    ];
    expect(fake.started).toEqual([]);
    expect(fake.active()).toBe(0);

    const results = await Promise.all(queries);

    expect(results).toEqual([
      'select',
      'select-distinct',
      'select-distinct-on',
      'insert',
      'update',
      'delete',
      'with-select',
      'query-find-first',
      'query-find-many',
      'execute',
    ]);
    // execute() starts eagerly when called, before the lazy builders are awaited.
    expect(fake.started).toEqual([
      'execute',
      'select',
      'select-distinct',
      'select-distinct-on',
      'insert',
      'update',
      'delete',
      'with-select',
      'query-find-first',
      'query-find-many',
    ]);
    expect(fake.maxActive()).toBe(1);
  });

  it('routes catch and finally on wrapped queries through the serialization queue', async () => {
    const fake = createFakeDb();
    const finalized: string[] = [];

    const caught = fake.serialized
      .select('failing', true)
      .from()
      .catch(error => `caught:${(error as Error).message}`);
    const afterCatch = fake.serialized.select('after-catch').from();

    await expect(Promise.all([caught, afterCatch])).resolves.toEqual([
      'caught:failed:failing',
      'after-catch',
    ]);
    expect(fake.started).toEqual(['failing', 'after-catch']);
    expect(fake.maxActive()).toBe(1);

    const finalizedQuery = fake.serialized
      .select('finalizing')
      .from()
      .finally(() => finalized.push('finalizing'));
    const afterFinally = fake.serialized.select('after-finally').from();

    await expect(Promise.all([finalizedQuery, afterFinally])).resolves.toEqual([
      'finalizing',
      'after-finally',
    ]);
    expect(finalized).toEqual(['finalizing']);
    expect(fake.started).toEqual(['failing', 'after-catch', 'finalizing', 'after-finally']);
    expect(fake.maxActive()).toBe(1);
  });

  it('serializes direct execute calls on wrapped query builders', async () => {
    const fake = createFakeDb();

    const results = await Promise.all([
      fake.serialized.select('first').from().execute(),
      fake.serialized.insert('second').values().execute(),
    ]);

    expect(results).toEqual(['first', 'second']);
    expect(fake.started).toEqual(['first', 'second']);
    expect(fake.maxActive()).toBe(1);
  });

  it('serializes execute calls on non-thenable prepared queries', async () => {
    const fake = createFakeDb();

    const first = fake.serialized.prepare('prepared-first').execute();
    const second = fake.serialized.prepare('prepared-second').execute();
    expect(fake.started).toEqual([]);

    await expect(Promise.all([first, second])).resolves.toEqual([
      'prepared-first',
      'prepared-second',
    ]);
    expect(fake.started).toEqual(['prepared-first', 'prepared-second']);
    expect(fake.maxActive()).toBe(1);
  });

  it('keeps running later operations after one rejects', async () => {
    const fake = createFakeDb();

    const results = await Promise.allSettled([
      fake.serialized.select('first', true).from(),
      fake.serialized.select('second').from(),
    ]);

    expect(results[0]?.status).toBe('rejected');
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'second' });
    expect(fake.started).toEqual(['first', 'second']);
    expect(fake.maxActive()).toBe(1);
  });

  it('holds the slot for a whole transaction', async () => {
    const fake = createFakeDb();

    const transaction = fake.serialized.transaction(async tx => {
      await tx.execute('inside');
      return 'committed';
    });
    const outside = fake.serialized.execute('outside');

    await expect(Promise.all([transaction, outside])).resolves.toEqual(['committed', 'outside']);
    expect(fake.events).toEqual([
      'transaction-start',
      'transaction-query:inside',
      'transaction-end',
      'start:outside',
      'end:outside',
    ]);
    expect(fake.maxActive()).toBe(1);
  });
});
